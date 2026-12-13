// 一个门店一把队列锁。分钟任务与下钟、结账、取消派钟都在同一把锁里判断，不提前下牌、不重复记日志。
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { SHIFT_END_KEY } from '@shared/stores';
import { canManageTechnicianPerformance } from '@shared/technician-access';
import { guard } from '../auth/guard';
import type { Tx } from '../db';
import { ctxOf, type Deps } from '../lib/context';
import { forbidden } from '../lib/errors';
import { saveRuleSetting } from '../lib/rule-settings';
import { currentStoreId, forEachStore } from '../lib/store-context';
import { parse } from '../lib/validate';
import { businessDate, setTxTimeouts } from './frontdesk/common';
import { lockQueue, logEvent, shiftEndRule, statusMap, type Status, writeStatus } from './clockroom-status';
import { locateSignOut } from './locations';
import { systemAutoStaffId } from './system-staff';

const ROUTE = '/api/admin/technicians/shift-end-rule';
export function registerShiftEndRule(app: FastifyInstance, deps: Deps) {
  app.get(ROUTE, { preHandler: guard() }, async (req) => {
    if (!canManageTechnicianPerformance(req.actor)) throw forbidden();
    return shiftEndRule(deps.sql);
  });
  app.put(ROUTE, { preHandler: guard() }, async (req) => {
    if (!canManageTechnicianPerformance(req.actor)) throw forbidden();
    const body = parse(z.object({ enabled: z.boolean() }).strict(), req.body);
    return saveRuleSetting(deps.sql, SHIFT_END_KEY, shiftEndRule, () => body, ctxOf(req));
  });
}

/** 只在持有队列锁且已将当前钟单收尾后调用，剩余已派待上或服务中的钟单继续保留。 */
export async function closeEndedShift(tx: Tx, id: number, status: Status, today: string, at: Date, afterSession: boolean) {
  if (!status.ended || (status.state !== 'on' && status.state !== 'rest')) return;
  const [tech] = await tx<{ techNo: string }[]>`
    SELECT t.tech_no FROM technicians t
    WHERE t.id = ${id} AND t.store_id = ${currentStoreId()} AND t.active AND t.suspended_at IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM technician_sessions s JOIN visits v ON v.id = s.visit_id
      WHERE s.technician_id = t.id AND s.status IN ('waiting','serving') AND v.status = 'open'
    )`;
  if (!tech) return;
  const staffId = await systemAutoStaffId(tx);
  if (afterSession && status.nextDuty) {
    await writeStatus(tx, id, today, { state: 'on', queueKey: at, rejectStreak: 0, dutyDate: status.nextDuty, shiftResult: 'retained' }, staffId, at);
    await logEvent(tx, { technicianId: id, kind: 'queue', detail: { reason: '跨班下钟，转为当班，需手动下牌' }, businessDate: today, at, staffId });
    return 'retained';
  }
  await writeStatus(tx, id, today, { ...status, state: 'off', shiftResult: 'off', rejectStreak: 0 }, staffId, at);
  await logEvent(tx, {
    technicianId: id,
    kind: 'sign_out',
    detail: { auto: 'shift_end', reason: '班次结束·自动下牌', techNo: tech.techNo, triggeredAt: at.toISOString(), dutyDate: status.dutyDate },
    staffId,
    businessDate: today,
    at,
  });
  return 'off';
}

/** 开机补扫，随后由单独的整分定时器触发，避免等待其他分钟任务。 */
export async function sweepTechnicianShifts(deps: Deps, now?: Date) {
  const failures: unknown[] = [];
  await forEachStore(deps.sql, async (storeId) => {
    try {
      if (!(await shiftEndRule(deps.sql)).enabled) return;
      await deps.sql.begin(async (tx) => {
        await setTxTimeouts(tx);
        await lockQueue(tx);
        const at = now ?? new Date();
        const today = await businessDate(tx, deps, at);
        const statuses = await statusMap(tx, today, deps.config.timezone, at);
        const closed: number[] = [];
        for (const [id, status] of statuses) {
          if ((await closeEndedShift(tx, id, status, today, at, false)) === 'off') closed.push(id);
        }
        // 只有未下钟的技师到点时不会写下牌日志，单独通知看板刷新排位。
        if (!closed.length && [...statuses.values()].some((s) => s.ended && (s.state === 'on' || s.state === 'rest'))) {
          await tx`SELECT pg_notify('yuzu_technician_change', ${`${currentStoreId()}:clock`})`;
        }
        // 所有状态都已写完，最后才写位置。
        if (closed.length) {
          const staffId = await systemAutoStaffId(tx);
          for (const id of closed) await locateSignOut(tx, id, { at, staffId });
        }
      });
    } catch (error) {
      // 单店锁超时不能阻止其他店的到点处理。
      failures.push(new Error(`门店 ${storeId} 班次下牌失败`, { cause: error }));
    }
  });
  if (failures.length) throw new AggregateError(failures, '班次结束自动下牌部分失败');
}

export function startShiftEndTimer(deps: Deps, report: (error: unknown) => void) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const tick = async () => {
    // 启动扫描跨过整分时，马上补扫这一分钟。
    const nextMinute = (Math.floor(Date.now() / 60_000) + 1) * 60_000;
    try {
      await sweepTechnicianShifts(deps);
    } catch (error) {
      report(error);
    } finally {
      if (!stopped) timer = setTimeout(() => void tick(), Math.max(0, nextMinute - Date.now()));
    }
  };
  void tick();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
