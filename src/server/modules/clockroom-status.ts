// 上牌状态与排位。写入均由调用方先锁技师队列；看板和派钟同时按时间核对，不依赖扫描先跑完。
import type { BoardTechnician, ClockEventKind, TechState } from '@shared/clockroom';
import { SHIFT_END_KEY } from '@shared/stores';
import { shiftDate } from '@shared/labels';
import type { Db, Tx } from '../db';
import { currentStoreId, DEFAULT_STORE_ID } from '../lib/store-context';
import { settingRow } from '../lib/store-settings';
import { approvedLeavesOn, type ApprovedLeave } from './technician-day';

export const lockQueue = (tx: Tx) => tx`SELECT pg_advisory_xact_lock(hashtext(${currentStoreId() === DEFAULT_STORE_ID ? 'technician_queue' : `technician_queue:${currentStoreId()}`}))`;

export async function shiftEndRule(db: Db) {
  return { enabled: (await settingRow<{ enabled: boolean }>(db, SHIFT_END_KEY))?.value.enabled === true };
}

export interface Status {
  state: TechState;
  queueKey: Date | null;
  rejectStreak: number;
  approvedLeave?: ApprovedLeave;
  /** 这次上牌对应的排班日期。换了营业日也仍按原班次结束时间判断。 */
  dutyDate?: string;
  /** 实际当班信息。过零点但还没切换营业日时可能已换到下一班。 */
  dutyShift?: BoardTechnician['shiftToday'];
  /** 当班已到点。有钟的保留原状态、退出排位，最后一张钟单结束时才实际下牌。 */
  ended?: boolean;
  /** 正在另一个班次里，最后一张钟单结束时转为当班。 */
  nextDuty?: string;
  shiftResult?: 'off' | 'retained' | null;
}
export const offStatus: Status = { state: 'off', queueKey: null, rejectStreak: 0 };

interface Recorded {
  technicianId: number;
  businessDate: string;
  state: TechState;
  queueKey: string;
  rejectStreak: number;
  dutyDate: string | null;
  shiftResult: 'off' | 'retained' | null;
}

interface Duty {
  technicianId: number;
  workDate: string;
  shiftId: number;
  name: string;
  startMinute: number;
  endMinute: number;
  started: boolean;
  ended: boolean;
}

/** 按排班当天的墙上时钟比较，跨零点的结束时间落在次日。每位技师每天一格。 */
async function duties(db: Db, today: string, timezone: string, at: Date) {
  const rows = await db<Duty[]>`
    SELECT c.technician_id, c.work_date, c.shift_id, s.name, s.start_minute, s.end_minute,
           c.work_date + make_interval(mins => s.start_minute) <= local_now AS started,
           c.work_date + make_interval(mins => s.end_minute, days => (s.end_minute <= s.start_minute)::int) <= local_now AS ended
    FROM technician_schedule c JOIN technician_shifts s ON s.id = c.shift_id
    CROSS JOIN (SELECT timezone(${timezone}::text, ${at}::timestamptz) AS local_now) clock
    WHERE s.store_id = ${currentStoreId()} AND s.active AND c.work_date BETWEEN ${today}::date - 1 AND ${today}::date + 1
    ORDER BY c.work_date`;
  const byTech = new Map<number, Duty[]>();
  for (const d of rows) byTech.set(d.technicianId, [...(byTech.get(d.technicianId) ?? []), d]);
  return byTech;
}

/** 已批准的休假优先于任何排班与在岗标记。休假审批自己调用时可只取原始状态。 */
export async function statusMap(db: Db, today: string, timezone: string, at: Date, includeLeave = true): Promise<Map<number, Status>> {
  const shifts = (await shiftEndRule(db)).enabled ? await duties(db, today, timezone, at) : null;
  const rows = await db<Recorded[]>`
    SELECT s.technician_id, s.business_date, s.state, s.queue_key, s.reject_streak, s.duty_date, s.shift_result
    FROM technician_status s JOIN technicians t ON t.id = s.technician_id
    WHERE t.store_id = ${currentStoreId()} AND t.active AND (s.business_date >= ${shiftDate(today, -1)} OR s.shift_result = 'retained') ORDER BY s.technician_id`;
  const map = new Map<number, Status>();
  for (const r of rows) {
    const id = r.technicianId;
    const plan = shifts?.get(id) ?? [];
    const current = plan.findLast((d) => d.started && !d.ended);
    const duty = plan.find((d) => d.workDate === (r.dutyDate ?? r.businessDate));
    const present = r.state === 'on' || r.state === 'rest';
    // 未排班、规则关闭时沿用原有营业日切换。仍在跨日班次内或还在收尾的不能提前变为未上牌。
    const keep = present && shifts && (duty?.started || r.shiftResult === 'retained');
    if (r.businessDate !== today && !keep) continue;
    const status: Status = { state: r.state, queueKey: new Date(r.queueKey), rejectStreak: r.rejectStreak };
    if (shifts) {
      status.dutyDate = present ? (r.dutyDate ?? r.businessDate) : (current?.workDate ?? today);
      status.shiftResult = r.shiftResult;
      if (present && duty) status.dutyShift = { id: duty.shiftId, name: duty.name, startMinute: duty.startMinute, endMinute: duty.endMinute };
      if (present && duty?.ended && r.shiftResult !== 'retained') {
        status.ended = true;
        if (current && current.workDate > duty.workDate) status.nextDuty = current.workDate;
      }
      if (r.state === 'off' && !current && (r.shiftResult === 'off' || plan.some((d) => d.workDate === today && d.ended))) status.ended = true;
    }
    map.set(id, status);
  }
  // 没上过牌或已过营业日的，凌晨上牌时优先取正在上的班次。
  for (const [id, plan] of shifts ?? []) {
    if (map.has(id)) continue;
    const current = plan.findLast((d) => d.started && !d.ended);
    map.set(id, { ...offStatus, dutyDate: current?.workDate ?? today, ended: !current && plan.some((d) => d.workDate === today && d.ended) });
  }
  if (includeLeave) {
    for (const leave of await approvedLeavesOn(db, today)) {
      map.set(leave.technicianId, { ...offStatus, state: 'leave', approvedLeave: leave });
    }
  }
  return map;
}

export async function writeStatus(tx: Tx, technicianId: number, today: string, s: Status, staffId: number, at: Date) {
  await tx`
    INSERT INTO technician_status (technician_id, business_date, state, queue_key, reject_streak, updated_at, updated_by, duty_date, shift_result)
    VALUES (${technicianId}, ${today}, ${s.state}, ${s.queueKey ?? at}, ${s.rejectStreak}, ${at}, ${staffId}, ${s.dutyDate ?? today}, ${s.shiftResult ?? null})
    ON CONFLICT (technician_id) DO UPDATE SET business_date = EXCLUDED.business_date, state = EXCLUDED.state, queue_key = EXCLUDED.queue_key,
      reject_streak = EXCLUDED.reject_streak, updated_at = EXCLUDED.updated_at, updated_by = EXCLUDED.updated_by,
      duty_date = EXCLUDED.duty_date, shift_result = EXCLUDED.shift_result`;
}

export async function logEvent(
  tx: Tx,
  e: { technicianId: number | null; sessionId?: number | null; kind: ClockEventKind; detail?: Record<string, unknown>; staffId: number; businessDate: string; at: Date },
) {
  await tx`
    INSERT INTO technician_events (technician_id, session_id, kind, detail, business_date, staff_id, created_at)
    VALUES (${e.technicianId}, ${e.sessionId ?? null}, ${e.kind}, ${tx.json((e.detail ?? {}) as never)}, ${e.businessDate}, ${e.staffId}, ${e.at})`;
}
