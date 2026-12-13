// 钟房（S6 第二步，v0.7.1）：技师上牌与轮钟队列、派钟、上钟 / 下钟计时、加钟、退钟与取消、钟房日志。
//
// 钱只在账单明细里：派钟、加钟都走前台挂账（frontdesk/bills.ts 的 postCharges，同一个事务里建钟单），退钟、取消作废明细。
// 钟单（technician_sessions）只记钟数、计划时长与状态；技师在钟上还是空闲由钟单推出来，客人离店后他的钟单不再占着他。
//
// 并发：所有改排位的操作先拿同一把「技师队列」咨询锁，再锁钟单与技师状态行；挂账、作废时排在「来访 → 账单 → 明细」之后
// （前台的加锁顺序：手牌 → 同行组 → 来访 → 账单 → 钟单与技师状态 → 会员），不会反向加锁。
// 服务的房间（v0.7.16 房态图）：派钟在技师队列之后、建钟单之前给房间（空间台账的一行）加共享锁；换房间只锁钟单一行、再给房间加共享锁。
// 空间台账停用空间、改业态时锁空间一行（排他）再查里面还没结束的钟单，不锁钟单，不会反向加锁。

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { canServe, gradeLabel, technicianText, tierFor, type CallType } from '@shared/technicians';
import { PRICE_TIER_LABELS, type PriceTier } from '@shared/catalog';
import { ZONE_LABELS } from '@shared/frontdesk';
import {
  DEFAULT_CLOCKROOM_RULES,
  EVENT_KIND_LABELS,
  type BoardSession,
  type BoardTechnician,
  type ClockEvent,
  type ClockEventKind,
  type ClockroomBoard,
  type ClockroomRules,
  type PendingLine,
} from '@shared/clockroom';
import { ISO_DATE } from '@shared/business-date';
import type { ClockSpace } from '@shared/floormap';
import { isTechnicianBusinessType, spaceLabel, TECHNICIAN_BUSINESS_TYPES } from '@shared/spaces';
import { isUniqueViolation, type Db, type Tx } from '../db';
import { guard, guardAny } from '../auth/guard';
import { writeAudit } from '../lib/audit';
import type { Actor, Deps, OpContext } from '../lib/context';
import { badRequest, conflict, notFound, unprocessable } from '../lib/errors';
import { idParam, parse, positiveCents } from '../lib/validate';
import { assertCanFix, assertOpen, businessDate, hashRequest, loadFrontdeskRules, lockVisits, nextDocNo, runIdempotent, saveKey, setTxTimeouts } from './frontdesk/common';
import { loadPricedItems } from './pricing';
import { loadTechnicianKinds, loadTechnicianRules, loadTechnicians } from './technicians';
import { announcerClaim, recentCalls, recordCall, setAnnouncer, spokenRoom } from './clock-calls';
import { groupNames, scheduleOn } from './technician-day';
import { lockQueue, logEvent, offStatus, statusMap, type Status, writeStatus } from './clockroom-status';
import { closeEndedShift, registerShiftEndRule } from './technician-shift-end';
import { assertTechnicianNotBooked } from './booking-guard';
import { locateSession, locateSessionEnd, locateSignIn, locateSignOut } from './locations';
import { ctxOf } from '../lib/context';
import { settingRow } from '../lib/store-settings';
import { currentStoreId } from '../lib/store-context';
import { assertSpaceNotInMaintenance } from './room-state';

export { lockQueue } from './clockroom-status';

export async function loadClockroomRules(db: Db): Promise<ClockroomRules> {
  const row = await settingRow<Partial<ClockroomRules>>(db, 'clockroom_rules');
  return { ...DEFAULT_CLOCKROOM_RULES, ...row?.value };
}

/** 在钟上或已派了钟（客人还在店）的钟单：技师编号 → 钟单 */
async function activeSessions(db: Db) {
  return db<{ id: number; technicianId: number; status: 'waiting' | 'serving'; callType: CallType; visitId: number }[]>`
    SELECT s.id, s.technician_id, s.status, s.call_type, s.visit_id
    FROM technician_sessions s JOIN visits v ON v.id = s.visit_id
    WHERE s.status IN ('waiting', 'serving') AND v.status = 'open' AND v.store_id = ${currentStoreId()}
    ORDER BY s.id`;
}

/** 在岗技师按排位排好：queue_key 越早越靠前，同一时刻按技师编号 */
function queueOrder(statuses: Map<number, Status>) {
  return [...statuses]
    .filter(([, s]) => s.state === 'on' && !s.ended && s.queueKey)
    .sort(([a, x], [b, y]) => x.queueKey!.getTime() - y.queueKey!.getTime() || a - b)
    .map(([id]) => id);
}

// ───────────────────────── 挂账时建钟单（frontdesk/bills.ts 调用） ─────────────────────────

export interface SessionPostOptions {
  /** 加钟：明细挂到这张上钟中的钟单 */
  extendId?: number;
  /** 加钟时另选一个项目（房态中心加钟＝再选一个项目，店主 2026-11-23，PC27）：项目可以与钟单的不同，计划时长按新项目的时长累加 */
  extendAnyItem?: boolean;
  /** 包房倒计时期间可能换房或已由别的终端加钟，锁住钟单后再次核对。 */
  expectedSession?: { spaceId: number; clocks?: number; minutes?: number };
  /**
   * 钟房派钟：立即上钟；轮钟不派给第一位时的原因；服务的房间（v0.7.16，可不选）；
   * 预约到店派钟（8.0.8，A04）记预约编号；assign 为给前台已点、交给钟房派钟的明细补派（8.0.8，A01：不另挂一笔）；
   * fixedTier：补派、转钟时价格档已经定了（不改金额），轮钟「该派给谁」只算这一档能做的技师；
   * excludeId：转钟时原技师（刚按退钟回到原位）不算在轮钟「该派给谁」里，与转钟对话框一致（Codex 审查 9470097）
   */
  dispatch?: {
    startNow: boolean;
    skipReason?: string;
    spaceId?: number;
    bookingId?: number;
    assign?: boolean;
    fixedTier?: PriceTier;
    excludeId?: number;
    /** 计划时长（分钟）照给的算，不按项目 × 钟数：转钟时原钟单挂了不同项目（房态中心加钟另选项目，PC27），照原来各项目的时长合计 */
    minutes?: number;
  };
  /** 按实际时间补录的纸质单：钟单直接记为已下钟，不动排位 */
  backfill?: boolean;
}

export interface SessionLine {
  itemId: number;
  quantity: number;
  technicianId: number;
  callType: CallType;
}

interface ServiceSpace {
  id: number;
  code: string;
  displayName: string;
}

/**
 * 服务的房间（v0.7.16）：空间台账里在用、可售的技师服务类空间。加共享锁：与空间台账停用空间、改业态（排他锁）串行，
 * 停用时就看得到刚派进这间的钟单。房间满了不拦（容量只是参考，待确认），选房间时页面上显示占用。
 */
export async function lockServiceSpace(tx: Tx, spaceId: number): Promise<ServiceSpace> {
  const [sp] = await tx<(ServiceSpace & { businessType: string; active: boolean; sellable: boolean })[]>`
    SELECT id, code, display_name, business_type, active, sellable FROM spaces WHERE id = ${spaceId} AND store_id = ${currentStoreId()} FOR SHARE`;
  if (!sp) throw notFound('房间不存在，请刷新后重新选择');
  const name = spaceLabel(sp.code, sp.displayName);
  if (!sp.active) throw conflict('SPACE_INACTIVE', `房间 ${name} 已停用，请换一间`);
  if (!isTechnicianBusinessType(sp.businessType)) {
    throw unprocessable('SPACE_NOT_SERVICE', `${name} 是「${sp.businessType}」，不是技师服务的房间（${TECHNICIAN_BUSINESS_TYPES.join('、')}），请换一间`);
  }
  if (!sp.sellable) throw conflict('SPACE_NOT_SELLABLE', `房间 ${name} 在空间台账里不可售，请换一间`);
  // 房态中心（8.1.15）：维修中的房间不能派钟、不能换进来（设维修时锁空间一行，与这里的共享锁排队）
  await assertSpaceNotInMaintenance(tx, sp.id, `房间 ${name}`);
  return { id: sp.id, code: sp.code, displayName: sp.displayName };
}

/**
 * 预约到店派钟（8.0.8，A04）：只读核对（不锁预约单，不会与预约的改动反向加锁）——技师预约、已点到店、到店登记的是这位客人；
 * 已经有一张没取消的钟单的提示已派。并发时靠钟单上预约编号的部分唯一索引兜底（insertSession）
 */
async function assertBookingDispatchable(tx: Tx, bookingId: number, visitId: number) {
  const [b] = await tx<{ bookingNo: string; kind: string; status: string; arrivalVisitId: number | null }[]>`
    SELECT booking_no, kind, status, arrival_visit_id FROM bookings WHERE id = ${bookingId}`;
  if (!b) throw notFound('预约单不存在');
  if (b.kind !== 'technician') throw unprocessable('BOOKING_KIND', `预约 ${b.bookingNo} 不是技师预约`);
  if (b.status !== 'arrived') throw conflict('BOOKING_NOT_ARRIVED', `预约 ${b.bookingNo} 还没点到店，请先在预约里点到店`);
  if (b.arrivalVisitId === null || Number(b.arrivalVisitId) !== visitId) {
    throw conflict('BOOKING_VISIT_MISMATCH', `预约 ${b.bookingNo} 到店时登记的不是这张手牌，请刷新后再派`);
  }
  const [s] = await tx<{ sessionNo: string }[]>`
    SELECT session_no FROM technician_sessions WHERE booking_id = ${bookingId} AND status IN ('waiting', 'serving', 'done') LIMIT 1`;
  if (s) throw conflict('BOOKING_DISPATCHED', `预约 ${b.bookingNo} 已经派过钟（${s.sessionNo}），不用再派`);
}

/** 建钟单：同一张预约并发派两次时，后到的撞上部分唯一索引，按「已派过」拒绝（整笔回滚） */
async function insertSession<T>(_tx: Tx, bookingId: number | null, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (e) {
    if (bookingId !== null && isUniqueViolation(e, 'technician_sessions_booking_uq')) throw conflict('BOOKING_DISPATCHED', '这张预约刚刚已经派过钟了，请刷新');
    throw e;
  }
}

/** 这位客人是会员时的会员（核对预约冲突时，这位会员自己约的不算） */
async function visitMember(tx: Tx, visitId: number): Promise<number | null> {
  const [v] = await tx<{ memberId: number | null }[]>`SELECT member_id FROM visits WHERE id = ${visitId}`;
  return v?.memberId === null || v?.memberId === undefined ? null : Number(v.memberId);
}

/**
 * 在挂账的事务里为每条技师明细建钟单（或加到正在上钟的钟单），返回各条明细的钟单编号。
 * 调用前已锁好来访与账单；这里再拿技师队列锁。
 */
export async function attachSessions(
  tx: Tx,
  deps: Deps,
  args: { visitId: number; tagCode: string; lines: SessionLine[]; date: string; at: Date; actor: Actor; options?: SessionPostOptions },
): Promise<number[]> {
  if (args.lines.length === 0) return [];
  const { at, actor, date, options = {} } = args;
  await lockQueue(tx);
  const space = options.dispatch?.spaceId !== undefined && options.extendId === undefined && !options.backfill ? await lockServiceSpace(tx, options.dispatch.spaceId) : null;
  const rules = await loadClockroomRules(tx);
  const today = await businessDate(tx, deps, at);
  const durations = new Map(
    (
      await tx<{ id: number; durationMinutes: number | null; name: string }[]>`
      SELECT id, duration_minutes, name FROM service_items WHERE id IN ${tx([...new Set(args.lines.map((l) => l.itemId))])}`
    ).map((r) => [r.id, r]),
  );
  const perClock = (itemId: number) => durations.get(itemId)?.durationMinutes ?? rules.defaultMinutes;
  const ids: number[] = [];

  if (options.extendId !== undefined) {
    const [s] = await tx<{ id: number; sessionNo: string; technicianId: number; visitId: number; itemId: number; status: string; spaceId: number | null; clocks: number; minutes: number }[]>`
      SELECT id, session_no, technician_id, visit_id, item_id, status, space_id, clocks, minutes FROM technician_sessions WHERE id = ${options.extendId} FOR UPDATE`;
    if (!s) throw notFound('钟单不存在');
    const expected = options.expectedSession;
    if (expected && (s.spaceId !== expected.spaceId || (expected.clocks !== undefined && s.clocks !== expected.clocks) || (expected.minutes !== undefined && s.minutes !== expected.minutes))) {
      throw conflict('SESSION_CHANGED', '房间或钟单已变更，请核对后再加钟');
    }
    for (const l of args.lines) {
      if (s.status !== 'serving') throw conflict('SESSION_NOT_SERVING', `钟单 ${s.sessionNo} 不在上钟中，不能加钟`);
      if (s.visitId !== args.visitId || s.technicianId !== l.technicianId || (!options.extendAnyItem && s.itemId !== l.itemId)) {
        throw conflict('SESSION_MISMATCH', '加钟的技师、项目或客人与钟单不一致，请刷新后重试');
      }
      // 加的这段时间不能和这位技师的预约重叠（测试会话 ded1958 的 P2）
      const [cur] = await tx<{ endsAt: Date }[]>`
        SELECT coalesce(started_at, ${at}) + make_interval(mins => minutes) AS ends_at FROM technician_sessions WHERE id = ${s.id}`;
      const from = new Date(cur!.endsAt).getTime();
      const t = (await loadTechnicians(tx, [s.technicianId])).get(s.technicianId);
      await assertTechnicianNotBooked(tx, {
        technicianId: s.technicianId,
        techLabel: t ? `${t.techNo} 号 ${t.name}` : '这位技师',
        from,
        to: from + perClock(l.itemId) * l.quantity * 60_000,
        memberId: await visitMember(tx, args.visitId),
        timeZone: deps.config.timezone,
      });
      await tx`UPDATE technician_sessions SET clocks = clocks + ${l.quantity}, minutes = minutes + ${perClock(l.itemId) * l.quantity} WHERE id = ${s.id}`;
      await logEvent(tx, { technicianId: s.technicianId, sessionId: s.id, kind: 'extend', detail: { clocks: l.quantity, callType: l.callType }, staffId: actor.id, businessDate: today, at });
      ids.push(s.id);
    }
    return ids;
  }

  const statuses = await statusMap(tx, today, deps.config.timezone, at);
  const active = await activeSessions(tx);
  const busyIds = new Set(active.map((s) => s.technicianId));
  const techs = await loadTechnicians(tx);
  for (const l of args.lines) {
    const t = techs.get(l.technicianId)!;
    const status = statuses.get(t.id) ?? offStatus;
    const minutes = options.dispatch?.minutes ?? perClock(l.itemId) * l.quantity;
    const item = durations.get(l.itemId)!;

    if (options.backfill) {
      // 补录的纸质单：服务早已做完，直接记为已下钟，不动排位
      const sessionNo = await nextDocNo(tx, 'technician_session', 'ZD', date);
      const [row] = await tx<{ id: number }[]>`
        INSERT INTO technician_sessions (session_no, technician_id, visit_id, item_id, call_type, clocks, minutes, status, business_date,
                                         created_by, created_at, started_by, started_at, ended_by, ended_at)
        VALUES (${sessionNo}, ${t.id}, ${args.visitId}, ${l.itemId}, ${l.callType}, ${l.quantity}, ${minutes}, 'done', ${date},
                ${actor.id}, ${at}, ${actor.id}, ${at}, ${actor.id}, ${new Date(Math.min(at.getTime() + minutes * 60_000, Date.now()))})
        RETURNING id`;
      await logEvent(tx, {
        technicianId: t.id,
        sessionId: row!.id,
        kind: 'dispatch',
        detail: { item: item.name, clocks: l.quantity, callType: l.callType, tag: args.tagCode, backfill: true },
        staffId: actor.id,
        businessDate: today,
        at: new Date(),
      });
      ids.push(row!.id);
      continue;
    }

    // 停牌、休假（8.0.8，B01）：前台挂账选技师、钟房派钟都不能选
    if (t.suspendedAt) throw unprocessable('TECHNICIAN_SUSPENDED', `${t.techNo} 号 ${t.name}停牌中（${t.suspendedReason ?? ''}），复牌后才能派钟`);
    if (status.state === 'leave') throw unprocessable('TECHNICIAN_ON_LEAVE', `${t.techNo} 号 ${t.name}今天休假，请换一位技师`);
    if (status.ended) throw unprocessable('TECHNICIAN_SHIFT_ENDED', `${t.techNo} 号 ${t.name}班次已结束，请换一位技师`);
    // 叫号时念的排位号（8.1.15）：派钟之前在轮钟队列里排第几
    const calledPosition = status.state === 'on' ? queueOrder(statuses).indexOf(t.id) + 1 : null;
    let start = false;
    if (options.dispatch) {
      if (status.state === 'off') throw unprocessable('TECHNICIAN_OFF', `${t.techNo} 号 ${t.name}今天还没上牌，请先上牌`);
      if (l.callType === 'rotation') {
        if (status.state !== 'on') throw unprocessable('TECHNICIAN_RESTING', `${t.techNo} 号 ${t.name}在休息，轮钟只派给在岗的技师`);
        if (busyIds.has(t.id)) throw conflict('TECHNICIAN_BUSY', `${t.techNo} 号 ${t.name}正在钟上，轮钟请派给空闲的技师`);
        const techRules = await loadTechnicianRules(tx);
        const prices = await tx<{ tier: 'standard' | 'professional' | 'premium' }[]>`SELECT tier FROM service_item_prices WHERE item_id = ${l.itemId}`;
        const [cat] = await tx<{ category: string }[]>`SELECT category FROM service_items WHERE id = ${l.itemId}`;
        const itemShape = { category: cat!.category, prices: prices.length ? prices : [{ tier: 'standard' as const }] };
        const fixed = options.dispatch.fixedTier;
        const excluded = options.dispatch.excludeId;
        const eligible = queueOrder(statuses).filter(
          (id) =>
            id !== excluded &&
            !busyIds.has(id) &&
            !techs.get(id)!.suspendedAt &&
            !canServe(techs.get(id)!, itemShape, techRules.tierByGrade) &&
            (fixed === undefined || tierFor(techs.get(id)!, itemShape, fixed, techRules.tierByGrade) === fixed),
        );
        const ahead = eligible.slice(0, Math.max(0, eligible.indexOf(t.id)));
        if (ahead.length > 0) {
          const first = techs.get(ahead[0]!)!;
          if (rules.skipNeedsReason && !options.dispatch.skipReason?.trim()) {
            throw unprocessable('SKIP_REASON_REQUIRED', `轮钟应派给排在前面的 ${first.techNo} 号 ${first.name}；要跳过请写原因`);
          }
          for (const id of ahead) {
            const s = techs.get(id)!;
            await logEvent(tx, {
              technicianId: id,
              kind: 'skip',
              detail: { reason: options.dispatch.skipReason?.trim() ?? '', to: `${t.techNo} 号 ${t.name}`, tag: args.tagCode, techNo: s.techNo },
              staffId: actor.id,
              businessDate: today,
              at,
            });
          }
        }
      }
      start = options.dispatch.startNow && !busyIds.has(t.id);
    }

    // 排位：轮钟派钟时排到队尾（默认）；点钟按规则不动牌 / 算一轮；「点钟期间轮到就排尾」在派轮钟时处理排在前面、正在上点钟的技师
    const before = status.queueKey;
    if (status.state === 'on') {
      const toEnd = (l.callType === 'rotation' && rules.afterRotation === 'dispatch') || (l.callType === 'designated' && rules.afterDesignated === 'end');
      if (toEnd) statuses.set(t.id, { ...status, queueKey: at });
      if (toEnd) await writeStatus(tx, t.id, today, { ...status, queueKey: at }, actor.id, at);
      if (l.callType === 'rotation' && rules.afterDesignated === 'passed' && before) {
        const designatedBusy = new Set(active.filter((s) => s.callType === 'designated').map((s) => s.technicianId));
        for (const id of queueOrder(statuses)) {
          const s = statuses.get(id)!;
          if (id !== t.id && designatedBusy.has(id) && s.queueKey! < before) {
            const moved = { ...s, queueKey: new Date(at.getTime() + 1) };
            statuses.set(id, moved);
            await writeStatus(tx, id, today, moved, actor.id, at);
            await logEvent(tx, { technicianId: id, kind: 'queue', detail: { reason: '点钟期间轮到，排到队尾' }, staffId: actor.id, businessDate: today, at });
          }
        }
      }
    }

    // 预约到店派钟（8.0.8，A04）：只读核对预约（已到店、到店手牌是这位客人、技师预约），一张预约同时只有一张没取消的钟单（唯一索引兜底）；
    // 在核对技师预约冲突之前，没点到店的提示先点到店（已到店的预约不再占技师的时段）
    const bookingId = options.dispatch?.bookingId ?? null;
    if (bookingId !== null) await assertBookingDispatchable(tx, bookingId, args.visitId);

    // 与技师预约不重叠（测试会话 ded1958 的 P2）：按这一钟计划的时段（马上上钟从此刻起，否则从这位技师手上的钟做完起）
    // 核对这位技师还占着时段的预约；这位客人自己约的不拦
    const [planned] = await tx<{ freeAt: Date | null }[]>`
      SELECT max(coalesce(started_at, ${at}) + make_interval(mins => minutes)) AS free_at FROM technician_sessions
      WHERE technician_id = ${t.id} AND status IN ('waiting', 'serving')`;
    const from = start ? at.getTime() : Math.max(at.getTime(), planned?.freeAt ? new Date(planned.freeAt).getTime() : 0);
    await assertTechnicianNotBooked(tx, {
      technicianId: t.id,
      techLabel: `${t.techNo} 号 ${t.name}`,
      from,
      to: from + minutes * 60_000,
      memberId: await visitMember(tx, args.visitId),
      timeZone: deps.config.timezone,
    });

    // 客人已离店、还记着在钟上的旧钟单先自动下钟，再上这一钟
    if (start) await closeStale(tx, deps, t.id, actor, at);
    const sessionNo = await nextDocNo(tx, 'technician_session', 'ZD', date);
    const [row] = await insertSession(
      tx,
      bookingId,
      () => tx<{ id: number }[]>`
      INSERT INTO technician_sessions (session_no, technician_id, visit_id, item_id, call_type, clocks, minutes, status, business_date,
                                       queue_key_before, created_by, created_at, started_by, started_at, space_id, booking_id)
      VALUES (${sessionNo}, ${t.id}, ${args.visitId}, ${l.itemId}, ${l.callType}, ${l.quantity}, ${minutes}, ${start ? 'serving' : 'waiting'}, ${date},
              ${before}, ${actor.id}, ${at}, ${start ? actor.id : null}, ${start ? at : null}, ${space?.id ?? null}, ${bookingId})
      RETURNING id`,
    );
    await logEvent(tx, {
      technicianId: t.id,
      sessionId: row!.id,
      kind: 'dispatch',
      detail: {
        item: item.name,
        clocks: l.quantity,
        callType: l.callType,
        tag: args.tagCode,
        via: options.dispatch?.assign ? 'assign' : options.dispatch ? 'clockroom' : 'frontdesk',
        ...(space ? { room: spaceLabel(space.code, space.displayName) } : {}),
        ...(bookingId !== null ? { booking: bookingId } : {}),
      },
      staffId: actor.id,
      businessDate: today,
      at,
    });
    if (start) await logEvent(tx, { technicianId: t.id, sessionId: row!.id, kind: 'start', staffId: actor.id, businessDate: today, at });
    // 排位播报（8.1.15）：派了钟就叫一次号，主播报终端取看板时念
    await recordCall(tx, { technician: t, sessionId: row!.id, kind: 'dispatch', position: calledPosition || null, room: spokenRoom(space), businessDate: today, staffId: actor.id, at });
    busyIds.add(t.id);
    ids.push(row!.id);
  }
  return ids;
}

// ───────────────────────── 作废明细后同步钟单（前台作废、钟房退钟共用） ─────────────────────────

interface SessionRow {
  id: number;
  sessionNo: string;
  technicianId: number;
  visitId: number;
  itemId: number;
  callType: CallType;
  clocks: number;
  minutes: number;
  status: 'waiting' | 'serving' | 'done' | 'cancelled' | 'rejected';
  queueKeyBefore: string | null;
  startedAt: string | null;
  spaceId: number | null;
  bookingId: number | null;
}

const lockSession = async (tx: Tx, id: number) =>
  (
    await tx<SessionRow[]>`
      SELECT id, session_no, technician_id, visit_id, item_id, call_type, clocks, minutes, status, queue_key_before, started_at, space_id, booking_id
      FROM technician_sessions WHERE id = ${id} AND store_id = ${currentStoreId()} FOR UPDATE`
  )[0];

/**
 * 钟单挂了不同项目时（房态中心加钟另选项目，PC27）按有效明细各自项目的时长合计；只挂过钟单本身那个项目的返回 null（照原来的算法）。
 * 「挂过」连已作废的明细一起看：作废了另选的那一行以后，剩下的也要按项目时长重算，不能再按平均每钟（Codex 审查 9101d88）。
 */
export async function mixedSessionMinutes(tx: Tx, sessionId: number, itemId: number): Promise<number | null> {
  const [mixed] = await tx<{ n: number }[]>`SELECT count(*)::int AS n FROM bill_lines WHERE session_id = ${sessionId} AND item_id IS DISTINCT FROM ${itemId}`;
  if (!mixed || mixed.n === 0) return null;
  const rules = await loadClockroomRules(tx);
  const [r] = await tx<{ minutes: number }[]>`
    SELECT coalesce(sum(l.quantity * coalesce(i.duration_minutes, ${rules.defaultMinutes})), 0)::int AS minutes
    FROM bill_lines l LEFT JOIN service_items i ON i.id = l.item_id
    WHERE l.session_id = ${sessionId} AND l.status = 'active'`;
  return r!.minutes;
}

/**
 * 钟单的明细作废之后：还剩有效明细时按剩下的钟数改钟单；一条都不剩时钟单作废（没上钟为取消，上了钟为被退钟），
 * 技师按规则回到原位，连续被退钟到次数排到队尾。调用前已锁好来访、账单与明细，并已拿技师队列锁。
 */
export async function syncSessionAfterVoid(tx: Tx, deps: Deps, sessionId: number, reason: string, actor: Actor, at: Date) {
  const s = await lockSession(tx, sessionId);
  if (!s || (s.status !== 'waiting' && s.status !== 'serving')) return;
  const [left] = await tx<{ clocks: number }[]>`
    SELECT coalesce(sum(quantity), 0)::int AS clocks FROM bill_lines WHERE session_id = ${sessionId} AND status = 'active'`;
  const today = await businessDate(tx, deps, at);
  if (left!.clocks > 0) {
    const mixed = await mixedSessionMinutes(tx, s.id, Number(s.itemId));
    const minutes = mixed ?? Math.max(1, Math.round(s.minutes / s.clocks)) * left!.clocks;
    await tx`UPDATE technician_sessions SET clocks = ${left!.clocks}, minutes = ${Math.max(1, minutes)} WHERE id = ${s.id}`;
    return;
  }
  const rejected = s.status === 'serving';
  await tx`
    UPDATE technician_sessions SET status = ${rejected ? 'rejected' : 'cancelled'}, ended_at = ${at}, ended_by = ${actor.id}, void_reason = ${reason}
    WHERE id = ${s.id}`;
  await logEvent(tx, { technicianId: s.technicianId, sessionId: s.id, kind: rejected ? 'reject' : 'cancel', detail: { reason }, staffId: actor.id, businessDate: today, at });

  const rules = await loadClockroomRules(tx);
  const status = (await statusMap(tx, today, deps.config.timezone, at)).get(s.technicianId) ?? offStatus;
  const result = await closeEndedShift(tx, s.technicianId, status, today, at, true);
  if (!result && status.state !== 'off') {
    let next = { ...status };
    if (rules.rejectKeepsPlace && s.queueKeyBefore) next.queueKey = new Date(s.queueKeyBefore);
    if (rejected) {
      next.rejectStreak = status.rejectStreak + 1;
      if (rules.rejectEndAfter > 0 && next.rejectStreak >= rules.rejectEndAfter) {
        next = { ...next, queueKey: at, rejectStreak: 0 };
        await logEvent(tx, { technicianId: s.technicianId, kind: 'queue', detail: { reason: `连续被退钟 ${rules.rejectEndAfter} 次，排到队尾` }, staffId: actor.id, businessDate: today, at });
      }
    }
    await writeStatus(tx, s.technicianId, today, next, actor.id, at);
  }
  // 实时位置（v0.7.17）：上了钟被退钟，技师回休息区（没设的离开那间房）；没上钟的取消不动。
  // 业务行（钟单、技师状态）都锁好、写好之后最后记，之后不再等别的业务锁
  if (rejected || result === 'off') await locateSessionEnd(tx, [{ id: s.id, technicianId: s.technicianId, spaceId: s.spaceId, signedOut: result === 'off' }], { at, staffId: actor.id });
}

// ───────────────────────── 上钟、下钟、退钟 / 取消 ─────────────────────────

/** 客人已离店、却还记着在钟上的钟单：按离店时刻自动下钟（钟房忘了点下钟时，不再占着技师） */
async function closeStale(tx: Tx, deps: Deps, technicianId: number, actor: Actor, at: Date) {
  const stale = await tx<{ id: number; closedAt: string | null }[]>`
    SELECT s.id, v.closed_at FROM technician_sessions s JOIN visits v ON v.id = s.visit_id
    WHERE s.technician_id = ${technicianId} AND s.status = 'serving' AND v.status <> 'open' FOR UPDATE OF s`;
  const today = await businessDate(tx, deps, at);
  for (const s of stale) {
    const end = s.closedAt ? new Date(s.closedAt) : at;
    await tx`UPDATE technician_sessions SET status = 'done', ended_at = ${end}, ended_by = ${actor.id} WHERE id = ${s.id}`;
    await logEvent(tx, { technicianId, sessionId: s.id, kind: 'finish', detail: { auto: '客人已离店' }, staffId: actor.id, businessDate: today, at });
  }
}

export async function startSession(deps: Deps, id: number, ctx: OpContext) {
  await deps.sql.begin(async (tx) => {
    await setTxTimeouts(tx);
    await lockQueue(tx);
    const at = ctx.at ?? new Date();
    const s = await lockSession(tx, id);
    if (!s) throw notFound('钟单不存在');
    if (s.status !== 'waiting') throw conflict('SESSION_NOT_WAITING', `钟单 ${s.sessionNo} 已${s.status === 'serving' ? '上钟' : '结束'}，请刷新`);
    const [v] = await tx<{ status: string; visitNo: string }[]>`SELECT status, visit_no FROM visits WHERE id = ${s.visitId}`;
    if (v!.status !== 'open') throw conflict('VISIT_CLOSED', `来访 ${v!.visitNo} 已离店，不能再上钟`);
    await closeStale(tx, deps, s.technicianId, ctx.actor, at);
    const [other] = await tx<{ sessionNo: string }[]>`
      SELECT session_no FROM technician_sessions WHERE technician_id = ${s.technicianId} AND status = 'serving' AND id <> ${s.id}`;
    if (other) throw conflict('TECHNICIAN_BUSY', `这位技师还在钟单 ${other.sessionNo} 上，请先下钟`);
    await tx`UPDATE technician_sessions SET status = 'serving', started_at = ${at}, started_by = ${ctx.actor.id} WHERE id = ${s.id}`;
    await logEvent(tx, { technicianId: s.technicianId, sessionId: s.id, kind: 'start', staffId: ctx.actor.id, businessDate: await businessDate(tx, deps, at), at });
    // 实时位置（v0.7.17）：技师与客人在钟单记的房间
    await locateSession(tx, s.id, 'session_start', { at, staffId: ctx.actor.id });
  });
  return clockroomBoard(deps.sql, deps);
}

/**
 * 下钟（钟单已锁、已拿技师队列锁）：记实际时长；轮钟按规则排到队尾，连续被退钟的次数清零。
 * auto 为自动下钟的原因；还没上钟的（只有结账时一起收尾才会）上钟、下钟都记在这一刻，实际 0 分钟。
 */
async function finishLocked(tx: Tx, deps: Deps, s: SessionRow, actor: Actor, at: Date, auto?: string, locate = true) {
  const start = s.startedAt ? new Date(s.startedAt) : at;
  const end = new Date(Math.max(at.getTime(), start.getTime()));
  await tx`
    UPDATE technician_sessions SET status = 'done', started_at = ${start}, started_by = coalesce(started_by, ${actor.id}), ended_at = ${end}, ended_by = ${actor.id}
    WHERE id = ${s.id}`;
  const today = await businessDate(tx, deps, at);
  const actual = Math.round((end.getTime() - start.getTime()) / 60_000);
  await logEvent(tx, {
    technicianId: s.technicianId,
    sessionId: s.id,
    kind: 'finish',
    detail: { minutes: actual, planned: s.minutes, ...(auto ? { auto } : {}) },
    staffId: actor.id,
    businessDate: today,
    at,
  });
  const rules = await loadClockroomRules(tx);
  const status = (await statusMap(tx, today, deps.config.timezone, at)).get(s.technicianId) ?? offStatus;
  const result = await closeEndedShift(tx, s.technicianId, status, today, at, true);
  if (!result && status.state !== 'off') {
    const toEnd = s.callType === 'rotation' && rules.afterRotation === 'finish';
    await writeStatus(tx, s.technicianId, today, { ...status, queueKey: toEnd ? at : status.queueKey, rejectStreak: 0 }, actor.id, at);
  }
  // 实时位置（v0.7.17）：在钟上的下钟，技师回休息区（没设的离开那间房）；还没上钟的（结账时一起收尾）不动。
  // 业务行（钟单、技师状态）都锁好、写好之后最后记，之后不再等别的业务锁
  if (locate && s.status === 'serving') await locateSessionEnd(tx, [{ id: s.id, technicianId: s.technicianId, spaceId: s.spaceId, signedOut: result === 'off' }], { at, staffId: actor.id });
  return result;
}

const RoomFinish = z.object({ spaceId: z.number().int().positive(), clocks: z.number().int().positive(), minutes: z.number().int().positive() });

export async function finishSession(deps: Deps, id: number, ctx: OpContext, expected?: z.infer<typeof RoomFinish>) {
  await deps.sql.begin(async (tx) => {
    await setTxTimeouts(tx);
    await lockQueue(tx);
    const at = ctx.at ?? new Date();
    const s = await lockSession(tx, id);
    if (!s) throw notFound('钟单不存在');
    if (s.status !== 'serving') throw conflict('SESSION_NOT_SERVING', `钟单 ${s.sessionNo} 不在上钟中，请刷新`);
    if (expected && (s.spaceId !== expected.spaceId || s.clocks !== expected.clocks || s.minutes !== expected.minutes)) {
      throw conflict('SESSION_CHANGED', '房间或钟单已变更，请核对后再下钟');
    }
    await finishLocked(tx, deps, s, ctx.actor, at);
  });
  return clockroomBoard(deps.sql, deps);
}

/** 这几位客人还没结束的钟单（结账前核对时列出来：结账时一起收尾） */
export async function openSessionsOf(db: Db, visitIds: number[]) {
  return db<{ sessionNo: string; tagCode: string; techNo: string; techName: string; itemName: string; clocks: number; status: 'waiting' | 'serving' }[]>`
    SELECT s.session_no, h.code AS tag_code, t.tech_no, t.name AS tech_name, i.name AS item_name, s.clocks, s.status
    FROM technician_sessions s JOIN technicians t ON t.id = s.technician_id JOIN service_items i ON i.id = s.item_id
    JOIN visits v ON v.id = s.visit_id JOIN hand_tags h ON h.id = v.tag_id
    WHERE s.visit_id IN ${db(visitIds)} AND s.status IN ('waiting', 'serving') ORDER BY s.id`;
}

/**
 * 结账（frontdesk/checkout.ts 调用，来访与账单已锁）：这几位客人还没结束的钟单一起收尾——在钟上的按结账时刻下钟；
 * 还没上钟的按已做完记（明细已经结进账单；客人没做的应在结账前取消派钟，结账核对里会列出来提醒）。
 * 客人离店后不再占着技师，反结账重开账单也不会再冒出来。没有钟单时不拿技师队列锁，平时结账不受影响。
 */
export async function settleSessionsAtCheckout(
  tx: Tx,
  deps: Deps,
  visitIds: number[],
  actor: Actor,
  at: Date,
): Promise<{ id: number; technicianId: number; spaceId: number | null; signedOut: boolean }[]> {
  const [any] = await tx<{ id: number }[]>`SELECT id FROM technician_sessions WHERE visit_id IN ${tx(visitIds)} AND status IN ('waiting', 'serving') LIMIT 1`;
  if (!any) return [];
  await lockQueue(tx);
  const rows = await tx<SessionRow[]>`
    SELECT id, session_no, technician_id, visit_id, item_id, call_type, clocks, minutes, status, queue_key_before, started_at, space_id, booking_id
    FROM technician_sessions WHERE visit_id IN ${tx(visitIds)} AND status IN ('waiting', 'serving') ORDER BY id FOR UPDATE`;
  // 实时位置在结账最后一起记（先客人离店、再技师回休息区，按固定顺序锁当前位置）：这里只返回在钟上的
  const ended = new Map<number, { id: number; technicianId: number; spaceId: number | null; signedOut: boolean }>();
  for (const r of rows) {
    const result = await finishLocked(tx, deps, r, actor, at, r.status === 'waiting' ? '结账时还没上钟，按已做完记' : '结账离店', false);
    if (r.status === 'serving' || result === 'off') ended.set(r.technicianId, { id: r.id, technicianId: r.technicianId, spaceId: r.spaceId, signedOut: result === 'off' });
  }
  return [...ended.values()];
}

export const VoidSessionInput = z.object({
  reason: z.string().trim().min(2, '请填写原因（至少 2 个字）').max(180, '原因最多 180 字'),
});

/** 退钟（上了钟、客人不满意换人）/ 取消派钟（还没上钟）：作废这张钟单的全部明细，技师按规则回到原位 */
export async function voidSession(deps: Deps, id: number, raw: unknown, ctx: OpContext) {
  const { reason } = parse(VoidSessionInput, raw);
  const [peek] = await deps.sql<{ visitId: number }[]>`SELECT visit_id FROM technician_sessions WHERE id = ${id}`;
  if (!peek) throw notFound('钟单不存在');
  await deps.sql.begin(async (tx) => {
    await setTxTimeouts(tx);
    const at = ctx.at ?? new Date();
    // 来访 → 账单 → 明细 → 技师队列 → 钟单
    const visit = (await lockVisits(tx, [peek.visitId])).get(peek.visitId)!;
    assertOpen(visit);
    await tx`SELECT id FROM bills WHERE id = ${visit.billId} FOR UPDATE`;
    const [cur] = await tx<{ status: string; sessionNo: string }[]>`SELECT status, session_no FROM technician_sessions WHERE id = ${id}`;
    if (cur!.status !== 'waiting' && cur!.status !== 'serving') throw conflict('SESSION_CLOSED', `钟单 ${cur!.sessionNo} 已结束，不能再退钟`);
    const text = `${cur!.status === 'serving' ? '退钟' : '取消派钟'}：${reason}`;
    const lines = await tx<{ id: number; name: string; quantity: number; amount: number; postedBy: number; postedAt: string }[]>`
      SELECT id, name, quantity, amount, posted_by, posted_at FROM bill_lines WHERE session_id = ${id} AND status = 'active' ORDER BY id FOR UPDATE`;
    const rules = await loadFrontdeskRules(tx);
    for (const l of lines) assertCanFix(ctx.actor, l.postedBy, l.postedAt, rules, at, '这张钟单的挂账');
    for (const l of lines) {
      await tx`UPDATE bill_lines SET status = 'voided', void_reason = ${text}, voided_by = ${ctx.actor.id}, voided_at = ${at} WHERE id = ${l.id}`;
    }
    const total = lines.reduce((t, l) => t + l.amount, 0);
    if (lines.length) await tx`UPDATE bills SET amount_cents = amount_cents - ${total}, line_count = line_count - ${lines.length} WHERE id = ${visit.billId}`;
    await lockQueue(tx);
    await syncSessionAfterVoid(tx, deps, id, reason, ctx.actor, at);
    for (const l of lines) {
      await writeAudit(tx, {
        staffId: ctx.actor.id,
        action: 'frontdesk_void',
        targetType: 'visit',
        targetId: visit.id,
        detail: { visitNo: visit.visitNo, lineId: l.id, name: l.name, quantity: l.quantity, amount: l.amount, reason: text },
        ip: ctx.ip,
        businessDate: await businessDate(tx, deps, at),
      });
    }
  });
  return clockroomBoard(deps.sql, deps);
}

// ───────────────────────── 换房间（v0.7.16） ─────────────────────────

export const SessionSpaceInput = z.object({
  /** 换到的房间；null 为清掉房间 */
  spaceId: z.number().int().positive().nullable(),
  /**
   * 页面上看到的房间版本号（每换一次加 1）：对不上就拒绝，不悄悄覆盖。只比房间会漏掉「A 换成 C 又换回 A」，
   * 超时后迟到的「A → B」旧请求就会盖掉后来的修改；版本号只增不减，中间有过任何修改都对不上
   */
  expectedVersion: z.number().int().min(0),
});

/** 派钟后改服务的房间、补选房间（前台挂账建的钟单没有房间）、清掉房间：只锁钟单一行，再给新房间加共享锁 */
export async function setSessionSpace(deps: Deps, id: number, raw: unknown, ctx: OpContext) {
  const input = parse(SessionSpaceInput, raw);
  await deps.sql.begin(async (tx) => {
    await setTxTimeouts(tx);
    await setSessionSpaceTx(tx, deps, id, input, ctx);
  });
  return clockroomBoard(deps.sql, deps);
}

/**
 * 换房间（调用方的事务里；钟房经 setSessionSpace，房态中心的「换房」经 room-center-ops.ts——它先锁好两间房的房态行）。
 * 锁：钟单一行 → 新房间（共享锁）→ 当前位置
 */
export async function setSessionSpaceTx(tx: Tx, deps: Deps, id: number, input: { spaceId: number | null; expectedVersion: number }, ctx: OpContext) {
  const { spaceId, expectedVersion } = input;
  const at = ctx.at ?? new Date();
  const [s] = await tx<{ id: number; sessionNo: string; technicianId: number; status: string; spaceId: number | null; spaceVersion: number; visitStatus: string }[]>`
    SELECT s.id, s.session_no, s.technician_id, s.status, s.space_id, s.space_version, v.status AS visit_status
    FROM technician_sessions s JOIN visits v ON v.id = s.visit_id WHERE s.id = ${id} AND s.store_id = ${currentStoreId()} FOR UPDATE OF s`;
  if (!s) throw notFound('钟单不存在');
  if (s.status !== 'waiting' && s.status !== 'serving') throw conflict('SESSION_CLOSED', `钟单 ${s.sessionNo} 已结束，不能再换房间`);
  if (s.visitStatus !== 'open') throw conflict('VISIT_CLOSED', `钟单 ${s.sessionNo} 的客人已离店，不能再换房间`);
  // 已经是这间：重发、两个人同时选了同一间都照常返回（不改、不记日志）
  if (s.spaceId === spaceId) return;
  if (s.spaceVersion !== expectedVersion) throw conflict('SESSION_SPACE_STALE', `钟单 ${s.sessionNo} 的房间刚被改过，请刷新后再选`);
  const to = spaceId === null ? null : await lockServiceSpace(tx, spaceId);
  const [from] = s.spaceId === null ? [] : await tx<{ code: string; displayName: string }[]>`SELECT code, display_name FROM spaces WHERE id = ${s.spaceId}`;
  await tx`UPDATE technician_sessions SET space_id = ${spaceId}, space_version = space_version + 1 WHERE id = ${s.id}`;
  await logEvent(tx, {
    technicianId: s.technicianId,
    sessionId: s.id,
    kind: 'room',
    detail: { from: from ? spaceLabel(from.code, from.displayName) : null, to: to ? spaceLabel(to.code, to.displayName) : null },
    staffId: ctx.actor.id,
    businessDate: await businessDate(tx, deps, at),
    at,
  });
  // 实时位置（v0.7.17）：在钟上换房间，技师与客人到新房间；还没上钟的、清掉房间的不动（业务都写好之后最后记）
  if (s.status === 'serving' && spaceId !== null) await locateSession(tx, s.id, 'session_room', { at, staffId: ctx.actor.id });
}

// ───────────────────────── 待派钟、转钟（8.0.8） ─────────────────────────

export const AssignInput = z.object({
  /** 操作编号（与派钟、转钟一样走「结果待确认」：超时、断网后按编号查回或确认作废，Codex 审查 fb67dca） */
  clientKey: z.uuid('缺少有效的操作编号，请刷新页面后重试'),
  technicianId: z.number().int().positive(),
  callType: z.enum(['designated', 'rotation'], '上钟方式应为点钟或轮钟'),
  startNow: z.boolean().default(true),
  skipReason: z.string().trim().max(100, '原因最多 100 字').optional(),
  spaceId: z
    .number()
    .int()
    .positive()
    .nullish()
    .transform((v) => v ?? undefined),
  /** 预约到店派钟（A04）：前台已点、再按预约派的 */
  bookingId: z
    .number()
    .int()
    .positive()
    .nullish()
    .transform((v) => v ?? undefined),
});

/** 明细上记的价格档（只有一档、没记档的旧明细按标准档） */
const lineTier = (tier: PriceTier | null): PriceTier => tier ?? 'standard';

/** 这条明细的项目与技师：能不能做、价格档对不对得上（价格跟等级时，多档项目要与明细的档一样，不改金额） */
async function checkTechnicianForLine(tx: Tx, line: { itemId: number; tier: PriceTier | null; name: string }, technicianId: number) {
  const techRules = await loadTechnicianRules(tx);
  if (!techRules.enabled) throw unprocessable('TECHNICIAN_DISABLED', '技师功能已关闭，请刷新页面');
  const item = (await loadPricedItems(tx, [line.itemId])).get(line.itemId);
  if (!item) throw notFound('项目不存在');
  const t = (await loadTechnicians(tx, [technicianId])).get(technicianId);
  if (!t) throw notFound('技师不存在，请刷新后重新选择');
  const why = canServe(t, item, techRules.tierByGrade);
  if (why) throw unprocessable('TECHNICIAN_UNAVAILABLE', `${t.techNo} 号 ${t.name}：${why}，请换一位技师`);
  const tier = line.tier ?? item.prices[0]?.tier ?? 'standard';
  if (tierFor(t, item, tier, techRules.tierByGrade) !== tier) {
    throw conflict('TECHNICIAN_TIER', `${t.techNo} 号 ${t.name}是${gradeLabel(t.grade)}，「${line.name}」这一条按${PRICE_TIER_LABELS[tier]}档计价，请换一位同等级的技师（要换价格档请作废后重新点）`);
  }
  return t;
}

/**
 * 待派钟（8.0.8，A01）：前台已点、交给钟房派钟（没选技师）的技师明细，钟房补派——建钟单，把技师、上钟方式与钟单记到这条明细上，
 * 不另挂一笔（金额、价格档不变；明细保护触发器只放开这一种补记，补记过的不能再改）。
 * 锁：来访 → 账单 → 这条明细 → 技师队列 → 房间（共享锁）→ 技师状态 → 技师预约咨询锁（与派钟相同，只是不新增明细）。
 * 带操作编号（与派钟、转钟一样记成「挂账」类的编号，查回这位客人）：超时后同一编号重提返回原结果，作废了编号的原请求不会生效；
 * 换了编号再派给同一位技师照常返回，派给别人的拒绝。
 */
export async function assignLine(deps: Deps, lineId: number, raw: unknown, ctx: OpContext) {
  const input = parse(AssignInput, raw);
  const { clientKey: key, ...payload } = input;
  const requestHash = hashRequest({ lineId, ...payload });
  const [peek] = await deps.sql<{ visitId: number }[]>`
    SELECT v.id AS visit_id FROM bill_lines l JOIN visits v ON v.bill_id = l.bill_id WHERE l.id = ${lineId}`;
  if (!peek) throw notFound('这条明细不存在或不在手牌账单上');
  await runIdempotent(deps, { key, opType: 'bill_post', requestHash }, async (tx) => {
    const at = ctx.at ?? new Date();
    const visit = (await lockVisits(tx, [peek.visitId])).get(peek.visitId)!;
    assertOpen(visit);
    const [bill] = await tx<{ status: string }[]>`SELECT status FROM bills WHERE id = ${visit.billId} FOR UPDATE`;
    if (bill!.status !== 'open') throw conflict('BILL_CLOSED', '账单已结束，不能再派钟');
    const [l] = await tx<
      {
        id: number;
        billId: number;
        source: string;
        status: string;
        itemId: number | null;
        name: string;
        tier: PriceTier | null;
        quantity: number;
        technicianId: number | null;
        sessionId: number | null;
      }[]
    >`SELECT id, bill_id, source, status, item_id, name, tier, quantity, technician_id, session_id FROM bill_lines WHERE id = ${lineId} FOR UPDATE`;
    if (!l || Number(l.billId) !== Number(visit.billId)) throw notFound('这条明细不存在');
    if (l.status !== 'active') throw conflict('LINE_VOIDED', `「${l.name}」已作废，不用再派钟`);
    if (l.technicianId !== null) {
      // 换了编号按原样重点：已经派给这位了，照常返回（这个编号也记下，查回得到）
      if (Number(l.technicianId) === input.technicianId && l.sessionId !== null) {
        await saveKey(tx, key, 'bill_post', requestHash, visit.id, ctx.actor.id);
        return visit.id;
      }
      const other = (await loadTechnicians(tx, [Number(l.technicianId)])).get(Number(l.technicianId));
      throw conflict('LINE_ASSIGNED', `「${l.name}」已经派给 ${other ? `${other.techNo} 号 ${other.name}` : '别的技师'}了，请刷新`);
    }
    if (l.source !== 'therapist' || l.itemId === null) throw unprocessable('LINE_NOT_THERAPIST', `「${l.name}」不是需要技师的项目，不能派钟`);
    const t = await checkTechnicianForLine(tx, { itemId: Number(l.itemId), tier: l.tier, name: l.name }, input.technicianId);
    const [tag] = await tx<{ code: string }[]>`SELECT code FROM hand_tags WHERE id = ${visit.tagId}`;
    const date = await businessDate(tx, deps, at);
    const [sessionId] = await attachSessions(tx, deps, {
      visitId: visit.id,
      tagCode: tag!.code,
      lines: [{ itemId: Number(l.itemId), quantity: l.quantity, technicianId: t.id, callType: input.callType }],
      date,
      at,
      actor: ctx.actor,
      options: { dispatch: { startNow: input.startNow, skipReason: input.skipReason, spaceId: input.spaceId, bookingId: input.bookingId, assign: true, fixedTier: lineTier(l.tier) } },
    });
    await tx`UPDATE bill_lines SET technician_id = ${t.id}, call_type = ${input.callType}, session_id = ${sessionId!} WHERE id = ${l.id}`;
    await writeAudit(tx, {
      staffId: ctx.actor.id,
      action: 'clock_assign',
      targetType: 'visit',
      targetId: visit.id,
      detail: { visitNo: visit.visitNo, lineId: l.id, name: l.name, quantity: l.quantity, technician: technicianText({ ...t, callType: input.callType }) },
      ip: ctx.ip,
      businessDate: date,
    });
    // 实时位置（v0.7.17）：马上上钟的，技师与客人在钟单记的房间（业务都写好之后最后记）
    await locateSession(tx, sessionId!, 'session_start', { at, staffId: ctx.actor.id });
    await saveKey(tx, key, 'bill_post', requestHash, visit.id, ctx.actor.id);
    return visit.id;
  });
  return clockroomBoard(deps.sql, deps);
}

export const TransferInput = z.object({
  clientKey: z.uuid('缺少有效的操作编号，请刷新页面后重试'),
  technicianId: z.number().int().positive(),
  callType: z.enum(['designated', 'rotation'], '上钟方式应为点钟或轮钟'),
  reason: z.string().trim().min(2, '请填写转钟原因（至少 2 个字）').max(100, '原因最多 100 字'),
  skipReason: z.string().trim().max(100, '原因最多 100 字').optional(),
});

/**
 * 转钟（8.0.8，B05）：待上钟、上钟中的钟单转给另一位技师，一个事务里：原钟单的明细作废（原因「转钟：…」）、
 * 给新技师挂同项目同价格档同钟数的明细（金额不变）、建新钟单（原来在钟上的马上上钟，房间照旧），原技师按退钟 / 取消派钟的规则回到原位。
 * 带操作编号（新明细的挂账编号），超时重提返回原结果；同一张钟单只能转出一次（部分唯一索引兜底）。
 * 锁：来访 → 账单 → 原明细（id 升序）→ 技师队列 → 原钟单 → 房间（共享锁）→ 技师状态 → 技师预约咨询锁。
 */
export async function transferSession(deps: Deps, sessionId: number, raw: unknown, ctx: OpContext) {
  const input = parse(TransferInput, raw);
  const { clientKey: key, ...payload } = input;
  const requestHash = hashRequest({ sessionId, ...payload });
  const [peek] = await deps.sql<{ visitId: number }[]>`SELECT visit_id FROM technician_sessions WHERE id = ${sessionId}`;
  if (!peek) throw notFound('钟单不存在');
  await runIdempotent(deps, { key, opType: 'bill_post', requestHash }, async (tx) => {
    const at = ctx.at ?? new Date();
    const visit = (await lockVisits(tx, [peek.visitId])).get(peek.visitId)!;
    assertOpen(visit);
    const [bill] = await tx<{ status: string }[]>`SELECT status FROM bills WHERE id = ${visit.billId} FOR UPDATE`;
    if (bill!.status !== 'open') throw conflict('BILL_CLOSED', '账单已结束，不能再转钟');
    const [cur] = await tx<{ status: string; sessionNo: string; technicianId: number }[]>`
      SELECT status, session_no, technician_id FROM technician_sessions WHERE id = ${sessionId}`;
    if (cur!.status !== 'waiting' && cur!.status !== 'serving') throw conflict('SESSION_CLOSED', `钟单 ${cur!.sessionNo} 已结束，不能再转钟`);
    if (Number(cur!.technicianId) === input.technicianId) throw unprocessable('TRANSFER_SAME', '转给的是同一位技师，请换一位');
    const lines = await tx<
      { id: number; itemId: number; name: string; tier: PriceTier | null; unitPrice: number; quantity: number; amount: number; postedBy: number; postedAt: string; businessDate: string }[]
    >`
      SELECT id, item_id, name, tier, unit_price, quantity, amount, posted_by, posted_at, business_date
      FROM bill_lines WHERE session_id = ${sessionId} AND status = 'active' ORDER BY id FOR UPDATE`;
    if (lines.length === 0) throw conflict('SESSION_NO_LINES', `钟单 ${cur!.sessionNo} 没有有效的挂账，不能转钟（请刷新）`);
    const t = await checkTechnicianForLine(tx, { itemId: Number(lines[0]!.itemId), tier: lines[0]!.tier, name: lines[0]!.name }, input.technicianId);
    for (const l of lines.slice(1)) await checkTechnicianForLine(tx, { itemId: Number(l.itemId), tier: l.tier, name: l.name }, input.technicianId);
    const text = `转钟：${input.reason}`;
    // 挂了不同项目的钟单（房态中心加钟另选项目，PC27）：新钟单照各项目的时长合计，预约冲突也按它查（Codex 审查 9101d88）
    const [sessItem] = await tx<{ itemId: number }[]>`SELECT item_id FROM technician_sessions WHERE id = ${sessionId}`;
    const mixedMinutes = await mixedSessionMinutes(tx, sessionId, Number(sessItem!.itemId));
    for (const l of lines) {
      await tx`UPDATE bill_lines SET status = 'voided', void_reason = ${text}, voided_by = ${ctx.actor.id}, voided_at = ${at} WHERE id = ${l.id}`;
    }
    // 原钟单收尾（技师队列锁在这里拿）：明细都作废了，按退钟（在钟上）/ 取消派钟（还没上钟）的规则让原技师回到原位
    await lockQueue(tx);
    const old = (await lockSession(tx, sessionId))!;
    // 钟单不锁来访、账单（上钟、下钟只锁技师队列与钟单）：锁住以后再核对一次还没结束，结束了整笔回滚
    if (old.status !== 'waiting' && old.status !== 'serving') throw conflict('SESSION_CLOSED', `钟单 ${old.sessionNo} 刚刚已经结束，不能再转钟`);
    await syncSessionAfterVoid(tx, deps, sessionId, text, ctx.actor, at);
    const [tag] = await tx<{ code: string }[]>`SELECT code FROM hand_tags WHERE id = ${visit.tagId}`;
    const date = await businessDate(tx, deps, at);
    const quantity = lines.reduce((n, l) => n + l.quantity, 0);
    const [newId] = await attachSessions(tx, deps, {
      visitId: visit.id,
      tagCode: tag!.code,
      lines: [{ itemId: Number(old.itemId), quantity, technicianId: t.id, callType: input.callType }],
      date,
      at,
      actor: ctx.actor,
      options: {
        dispatch: {
          startNow: old.status === 'serving',
          skipReason: input.skipReason,
          spaceId: old.spaceId ?? undefined,
          bookingId: old.bookingId ?? undefined,
          fixedTier: lineTier(lines[0]!.tier),
          excludeId: Number(old.technicianId),
          ...(mixedMinutes !== null ? { minutes: mixedMinutes } : {}),
        },
      },
    });
    await tx`UPDATE technician_sessions SET transferred_from = ${sessionId} WHERE id = ${newId!}`;
    // 新明细照原来的挂账人、挂账时间与营业日（只换技师）：转钟不受「本人 15 分钟内」的限制，但之后作废新明细、新钟单
    // 照旧按原来那一笔的挂账人与时间核对，不能借转钟绕过更正权限（Codex 审查 9470097）
    for (const l of lines) {
      await tx`
        INSERT INTO bill_lines (bill_id, source, item_id, tier, name, unit_price, quantity, amount, post_key, business_date, posted_by, posted_at,
                                technician_id, call_type, session_id)
        VALUES (${visit.billId}, 'therapist', ${l.itemId}, ${l.tier}, ${l.name}, ${l.unitPrice}, ${l.quantity}, ${l.amount}, ${key}, ${l.businessDate},
                ${l.postedBy}, ${l.postedAt}, ${t.id}, ${input.callType}, ${newId!})`;
    }
    const [from] = await tx<{ techNo: string; name: string }[]>`SELECT tech_no, name FROM technicians WHERE id = ${old.technicianId}`;
    const [news] = await tx<{ sessionNo: string }[]>`SELECT session_no FROM technician_sessions WHERE id = ${newId!}`;
    await logEvent(tx, {
      technicianId: old.technicianId,
      sessionId,
      kind: 'transfer',
      detail: { to: `${t.techNo} 号 ${t.name}`, reason: input.reason, sessionNo: news!.sessionNo },
      staffId: ctx.actor.id,
      businessDate: date,
      at,
    });
    await logEvent(tx, {
      technicianId: t.id,
      sessionId: newId!,
      kind: 'transfer',
      detail: { from: `${from!.techNo} 号 ${from!.name}`, reason: input.reason, sessionNo: old.sessionNo },
      staffId: ctx.actor.id,
      businessDate: date,
      at,
    });
    const amount = lines.reduce((n, l) => n + l.amount, 0);
    await writeAudit(tx, {
      staffId: ctx.actor.id,
      action: 'clock_transfer',
      targetType: 'visit',
      targetId: visit.id,
      detail: {
        visitNo: visit.visitNo,
        from: `${from!.techNo} 号 ${from!.name}`,
        to: technicianText({ ...t, callType: input.callType }),
        sessions: [old.sessionNo, news!.sessionNo],
        quantity,
        amount,
        reason: input.reason,
      },
      ip: ctx.ip,
      businessDate: date,
    });
    // 实时位置：新技师马上上钟的到钟单的房间（原技师回休息区已在原钟单收尾时记）
    await locateSession(tx, newId!, 'session_start', { at, staffId: ctx.actor.id });
    await saveKey(tx, key, 'bill_post', requestHash, visit.id, ctx.actor.id);
    return visit.id;
  });
  return clockroomBoard(deps.sql, deps);
}

/** 派钟、换房间时可选的技师房：在用、可售的技师服务类空间，带现在的占用（客人在店、还没结束的钟单） */
export async function clockSpaces(db: Db): Promise<ClockSpace[]> {
  return db<ClockSpace[]>`
    SELECT sp.id, sp.code, sp.display_name, f.code AS floor_code, z.name AS zone_name, sp.business_type, sp.capacity,
           count(s.id) FILTER (WHERE s.status = 'serving')::int AS serving,
           count(s.id) FILTER (WHERE s.status = 'waiting')::int AS waiting
    FROM spaces sp JOIN floors f ON f.id = sp.floor_id LEFT JOIN zones z ON z.id = sp.zone_id
    LEFT JOIN technician_sessions s ON s.space_id = sp.id AND s.status IN ('waiting', 'serving')
      AND EXISTS (SELECT 1 FROM visits v WHERE v.id = s.visit_id AND v.status = 'open')
    WHERE sp.active AND sp.sellable AND sp.business_type IN ${db([...TECHNICIAN_BUSINESS_TYPES])} AND sp.store_id = ${currentStoreId()}
    GROUP BY sp.id, f.code, f.sort_order, z.name
    ORDER BY f.sort_order, f.code, sp.code`;
}

// ───────────────────────── 上牌、休息、下牌、排到队尾 ─────────────────────────

export const StateInput = z.object({
  action: z.enum(['sign_in', 'rest', 'back', 'sign_out', 'to_end', 'leave', 'suspend', 'resume'], '操作不正确'),
  reason: z.string().trim().max(100, '原因最多 100 字').optional(),
  /** 操作编号：休假、停牌、复牌必带（8.0.8 合并前 Codex 审查 e2cb70d），其余动作不带 */
  clientKey: z.uuid('缺少有效的操作编号，请刷新页面后重试').optional(),
});

/** 带操作编号、走「结果待确认」的动作：停牌跨天，休假管一整天，结果不明时不能让迟到的原请求覆盖之后的操作 */
const KEYED_STATE_ACTIONS: readonly string[] = ['leave', 'suspend', 'resume'];

/**
 * 上牌、休息、回牌、下牌、排到队尾；8.0.8 加休假（只管当天）、停牌（跨天，到复牌为止）、复牌。
 * 锁：技师队列 → 技师一行（停牌、复牌要改这一行时加排他锁）→ 技师状态。
 * 休假、停牌、复牌带操作编号（technician_state）：同一编号原样重提返回第一次的结果（没变化的也记下编号），
 * 确认作废的编号原请求迟到也不生效（写编号前核对作废）；其余动作照旧不带。
 */
export async function changeState(deps: Deps, technicianId: number, raw: unknown, ctx: OpContext) {
  const { action, reason, clientKey } = parse(StateInput, raw);
  if (action === 'to_end' && (reason ?? '').length < 2) throw unprocessable('REASON_REQUIRED', '排到队尾请写原因（例如：叫了不在岗、拒钟）');
  if (action === 'suspend' && (reason ?? '').length < 2) throw unprocessable('REASON_REQUIRED', '停牌请写原因（至少 2 个字）');
  const keyed = KEYED_STATE_ACTIONS.includes(action);
  if (keyed && !clientKey) throw badRequest('缺少有效的操作编号，请刷新页面后重试');
  const apply = async (tx: Tx) => {
    await setTxTimeouts(tx);
    await lockQueue(tx);
    const at = ctx.at ?? new Date();
    const [t] = await tx<{ id: number; techNo: string; name: string; active: boolean; suspendedAt: string | null; suspendedReason: string | null }[]>`
      SELECT id, tech_no, name, active, suspended_at, suspended_reason FROM technicians WHERE id = ${technicianId} AND store_id = ${currentStoreId()}
      ${action === 'suspend' || action === 'resume' ? tx`FOR UPDATE` : tx``}`;
    if (!t) throw notFound('技师不存在');
    if (!t.active) throw unprocessable('TECHNICIAN_INACTIVE', `${t.techNo} 号 ${t.name}已停用`);
    const label = `${t.techNo} 号 ${t.name}`;
    const today = await businessDate(tx, deps, at);
    const rules = await loadClockroomRules(tx);
    const s = (await statusMap(tx, today, deps.config.timezone, at)).get(t.id) ?? offStatus;
    if (s.ended && (action === 'sign_in' || action === 'back' || action === 'to_end')) {
      throw unprocessable('TECHNICIAN_SHIFT_ENDED', `${label}班次已结束，请等待下一班次或调整排班`);
    }
    const inStore = s.state === 'on' || s.state === 'rest';
    const assertIdle = async (what: string) => {
      const [busy] = await tx<{ sessionNo: string; status: string }[]>`
        SELECT s.session_no, s.status FROM technician_sessions s JOIN visits v ON v.id = s.visit_id
        WHERE s.technician_id = ${t.id} AND s.status IN ('waiting', 'serving') AND v.status = 'open' LIMIT 1`;
      if (busy) throw conflict('TECHNICIAN_BUSY', `${label}${busy.status === 'serving' ? '正在钟上' : '还有派了没上的钟'}（${busy.sessionNo}），先下钟或转钟再${what}`);
    };
    if (t.suspendedAt && action !== 'resume' && action !== 'sign_out') {
      throw unprocessable('TECHNICIAN_SUSPENDED', `${label}停牌中（${t.suspendedReason ?? ''}），请先复牌`);
    }
    // 8.1.15：休假单批了的，在钟房不能上牌、也不能在这里取消休假——先到技师管理里销假（停牌、复牌照旧）
    if (s.approvedLeave && action !== 'leave' && action !== 'suspend' && action !== 'resume') {
      const { fromDate, toDate } = s.approvedLeave;
      throw unprocessable('TECHNICIAN_LEAVE_APPROVED', `${label}在已批准的休假里（${fromDate === toDate ? fromDate : `${fromDate} 至 ${toDate}`}），要上牌请先到「技师管理 → 休假」销假`);
    }
    let next: Status | null;
    let detail: Record<string, unknown> = reason ? { reason } : {};
    switch (action) {
      case 'sign_in':
        if (s.state === 'on') return;
        // 当天休息后再上牌也按回牌处理；休假的上牌即取消休假
        next = {
          dutyDate: s.dutyDate,
          shiftResult: s.state === 'rest' ? s.shiftResult : null,
          state: 'on',
          queueKey: s.state === 'rest' && !rules.backToEnd ? s.queueKey : at,
          rejectStreak: s.rejectStreak,
        };
        if (s.state === 'leave') detail = { ...detail, from: 'leave' };
        break;
      case 'back':
        if (s.state !== 'rest') throw conflict('NOT_RESTING', `${label}不在休息`);
        next = { ...s, state: 'on', queueKey: rules.backToEnd ? at : s.queueKey, rejectStreak: s.rejectStreak };
        break;
      case 'rest':
        if (s.state !== 'on') throw conflict('NOT_ON', `${label}不在岗`);
        next = { ...s, state: 'rest' };
        break;
      case 'sign_out':
        if (s.state === 'off') return;
        // 休假的点「取消休假」也走这里：回到未上牌
        if (s.state === 'leave') detail = { ...detail, from: 'leave' };
        next = { ...s, state: 'off', shiftResult: null };
        break;
      case 'to_end':
        if (s.state !== 'on') throw conflict('NOT_ON', `${label}不在岗`);
        next = { ...s, queueKey: at };
        break;
      case 'leave':
        if (s.state === 'leave') return;
        await assertIdle('设休假');
        next = { ...s, state: 'leave', shiftResult: null, queueKey: s.queueKey ?? at };
        break;
      case 'suspend':
        if (t.suspendedAt) return;
        await assertIdle('停牌');
        await tx`UPDATE technicians SET suspended_at = ${at}, suspended_reason = ${reason!}, suspended_by = ${ctx.actor.id}, updated_at = ${at} WHERE id = ${t.id}`;
        // 停牌的不在队列里：在岗、休息、休假的都回到未上牌
        next = s.state === 'off' ? null : { ...s, state: 'off', shiftResult: null };
        break;
      case 'resume':
        if (!t.suspendedAt) return;
        await tx`UPDATE technicians SET suspended_at = NULL, suspended_reason = NULL, suspended_by = NULL, updated_at = ${at} WHERE id = ${t.id}`;
        detail = { ...detail, suspendedReason: t.suspendedReason };
        next = null;
        break;
    }
    if (next) await writeStatus(tx, t.id, today, next, ctx.actor.id, at);
    await logEvent(tx, { technicianId: t.id, kind: action, detail, staffId: ctx.actor.id, businessDate: today, at });
    // 实时位置（v0.7.17）：上牌（没在店的才算到店）在技师休息区；下牌、在店时设休假、停牌算离店
    if (action === 'sign_in' && !inStore) await locateSignIn(tx, [t.id], { at, staffId: ctx.actor.id });
    if ((action === 'sign_out' || action === 'leave' || action === 'suspend') && inStore) await locateSignOut(tx, t.id, { at, staffId: ctx.actor.id });
  };
  if (keyed) {
    const requestHash = hashRequest({ technicianId, action, reason: reason ?? null });
    await runIdempotent(deps, { key: clientKey!, opType: 'technician_state', requestHash }, async (tx) => {
      await apply(tx);
      await saveKey(tx, clientKey!, 'technician_state', requestHash, technicianId, ctx.actor.id);
      return technicianId;
    });
  } else {
    await deps.sql.begin(async (tx) => apply(tx));
  }
  return clockroomBoard(deps.sql, deps);
}

/** 全部上牌：在职、今天还没上牌的技师按名册顺序上牌（已在岗、休息、休假、停牌的不动；8.1.15 起今天排休的也不动） */
export async function signInAll(deps: Deps, ctx: OpContext) {
  await deps.sql.begin(async (tx) => {
    await setTxTimeouts(tx);
    await lockQueue(tx);
    const at = ctx.at ?? new Date();
    const today = await businessDate(tx, deps, at);
    const statuses = await statusMap(tx, today, deps.config.timezone, at);
    // 8.1.15：排班表上今天排休的跳过（要上可以单独点上牌）
    const schedule = await scheduleOn(tx, today);
    let i = 0;
    const signed: number[] = [];
    for (const t of (await loadTechnicians(tx)).values()) {
      if (!t.active || t.suspendedAt || statuses.get(t.id)?.ended || (statuses.get(t.id)?.state ?? 'off') !== 'off' || schedule.get(t.id)?.rest) continue;
      const key = new Date(at.getTime() + i++);
      await writeStatus(tx, t.id, today, { state: 'on', queueKey: key, rejectStreak: 0, dutyDate: statuses.get(t.id)?.dutyDate }, ctx.actor.id, at);
      await logEvent(tx, { technicianId: t.id, kind: 'sign_in', detail: { all: true }, staffId: ctx.actor.id, businessDate: today, at });
      signed.push(t.id);
    }
    await locateSignIn(tx, signed, { at, staffId: ctx.actor.id });
  });
  return clockroomBoard(deps.sql, deps);
}

// ───────────────────────── 休假单与今天的排位、手动叫号（8.1.15） ─────────────────────────

/**
 * 休假单批准、销假时同步今天的上牌状态（技师管理调用；调用前已拿技师队列锁、锁好技师一行与休假单）。
 * on：批准的休假含今天——在钟上、有派了没上的钟的拒绝（先下钟或转钟），当天记着在岗、休息的改成休假，在店的算离店；
 * off：销假——当天记着休假的回到未上牌，之后照常上牌。都记进钟房日志。
 */
export async function syncLeaveToday(tx: Tx, deps: Deps, t: { id: number; label: string }, mode: 'on' | 'off', leaveId: number, ctx: OpContext, at: Date) {
  const today = await businessDate(tx, deps, at);
  const s = (await statusMap(tx, today, deps.config.timezone, at, false)).get(t.id) ?? offStatus;
  if (mode === 'off') {
    if (s.state === 'leave') await writeStatus(tx, t.id, today, { ...s, state: 'off' }, ctx.actor.id, at);
    await logEvent(tx, { technicianId: t.id, kind: 'sign_out', detail: { from: 'leave', reason: `休假单 ${leaveId} 销假` }, staffId: ctx.actor.id, businessDate: today, at });
    return;
  }
  const [busy] = await tx<{ sessionNo: string; status: string }[]>`
    SELECT s.session_no, s.status FROM technician_sessions s JOIN visits v ON v.id = s.visit_id
    WHERE s.technician_id = ${t.id} AND s.status IN ('waiting', 'serving') AND v.status = 'open' LIMIT 1`;
  if (busy) {
    throw conflict('TECHNICIAN_BUSY', `${t.label}${busy.status === 'serving' ? '正在钟上' : '还有派了没上的钟'}（${busy.sessionNo}），先下钟或转钟再批准今天开始的休假`);
  }
  if (s.state === 'on' || s.state === 'rest') {
    await writeStatus(tx, t.id, today, { ...s, state: 'leave', queueKey: s.queueKey ?? at }, ctx.actor.id, at);
    await locateSignOut(tx, t.id, { at, staffId: ctx.actor.id });
  }
  await logEvent(tx, { technicianId: t.id, kind: 'leave', detail: { reason: `休假单 ${leaveId} 批准` }, staffId: ctx.actor.id, businessDate: today, at });
}

const CallInput = z.object({
  technicianId: z.number().int().positive(),
  /** 叫的是哪一张钟单（念它的房间）；不带的念这位技师手上先派的那一张，没有就只念排位 */
  sessionId: z.number().int().positive().nullish(),
});

/** 手动叫号（8.1.15）：再叫一次这位技师。只记一条叫号（只追加），不动排位与钟单；主播报终端取看板时念 */
async function callTechnician(deps: Deps, raw: unknown, ctx: OpContext) {
  const { technicianId, sessionId } = parse(CallInput, raw);
  await deps.sql.begin(async (tx) => {
    await setTxTimeouts(tx);
    await lockQueue(tx);
    const at = ctx.at ?? new Date();
    const t = (await loadTechnicians(tx, [technicianId])).get(technicianId);
    if (!t || !t.active) throw notFound('技师不存在或已停用');
    const today = await businessDate(tx, deps, at);
    const statuses = await statusMap(tx, today, deps.config.timezone, at);
    const s = statuses.get(t.id) ?? offStatus;
    const why = s.ended ? '班次已结束' : t.suspendedAt ? '停牌中' : s.state === 'leave' ? '今天休假' : s.state === 'off' ? '今天还没上牌' : null;
    if (why) throw unprocessable('TECHNICIAN_NOT_ON', `${t.techNo} 号 ${t.name}${why}，不能叫号`);
    const [session] = await tx<{ id: number; code: string | null; displayName: string | null }[]>`
      SELECT s.id, sp.code, sp.display_name FROM technician_sessions s JOIN visits v ON v.id = s.visit_id LEFT JOIN spaces sp ON sp.id = s.space_id
      WHERE s.technician_id = ${t.id} AND s.status IN ('waiting', 'serving') AND v.status = 'open' ${sessionId ? tx`AND s.id = ${sessionId}` : tx``}
      ORDER BY (s.status = 'waiting') DESC, s.id LIMIT 1`;
    if (sessionId && !session) throw conflict('SESSION_CLOSED', '这张钟单已经结束，或者不是这位技师的，请刷新');
    await recordCall(tx, {
      technician: t,
      sessionId: session?.id ?? null,
      kind: 'manual',
      position: s.state === 'on' ? queueOrder(statuses).indexOf(t.id) + 1 || null : null,
      room: spokenRoom(session?.code ? { code: session.code, displayName: session.displayName } : null),
      businessDate: today,
      staffId: ctx.actor.id,
      at,
    });
  });
  return clockroomBoard(deps.sql, deps);
}

// ───────────────────────── 看板与日志 ─────────────────────────

export async function clockroomBoard(db: Db, deps: Deps): Promise<ClockroomBoard> {
  const [now] = await db<{ now: string }[]>`SELECT now() AS now`;
  const at = new Date(now!.now);
  const today = await businessDate(db, deps, at);
  const rules = await loadClockroomRules(db);
  const techRules = await loadTechnicianRules(db);
  const statuses = await statusMap(db, today, deps.config.timezone, at);
  const order = queueOrder(statuses);
  const techs = await loadTechnicians(db);
  const sessions = await db<
    (Omit<BoardSession, 'plannedEnd' | 'guest' | 'space'> & { memberName: string | null; guestLabel: string; spaceId: number | null; spaceCode: string | null; spaceName: string | null })[]
  >`
    SELECT s.id, s.session_no, s.technician_id, t.tech_no, t.name AS tech_name, s.visit_id, h.code AS tag_code, v.zone,
           m.name AS member_name, v.guest_label, s.item_id, i.name AS item_name, s.call_type, s.clocks, s.minutes, s.status, s.created_at, s.started_at,
           s.space_id, s.space_version, sp.code AS space_code, sp.display_name AS space_name
    FROM technician_sessions s JOIN technicians t ON t.id = s.technician_id JOIN visits v ON v.id = s.visit_id
    JOIN hand_tags h ON h.id = v.tag_id JOIN service_items i ON i.id = s.item_id LEFT JOIN members m ON m.id = v.member_id
    LEFT JOIN spaces sp ON sp.id = s.space_id
    WHERE s.status IN ('waiting', 'serving') AND v.status = 'open' AND v.store_id = ${currentStoreId()}
    ORDER BY (s.status = 'serving') DESC, coalesce(s.started_at, s.created_at), s.id`;
  const clocks = await db<{ technicianId: number; callType: CallType; clocks: number }[]>`
    SELECT technician_id, call_type, sum(quantity)::int AS clocks FROM bill_lines
    WHERE technician_id IS NOT NULL AND status = 'active' AND business_date = ${today} GROUP BY 1, 2`;
  const todayOf = (id: number) => clocks.filter((c) => c.technicianId === id).reduce((n, c) => n + c.clocks, 0);
  // 待派钟（8.0.8，A01）：客人在店、还没有技师的技师明细，按点单先后
  const pending = await db<(Omit<PendingLine, 'guest' | 'postedAt'> & { memberName: string | null; guestLabel: string; postedAt: string })[]>`
    SELECT l.id AS line_id, v.id AS visit_id, h.code AS tag_code, v.zone, m.name AS member_name, v.guest_label, l.item_id, l.name AS item_name,
           l.tier, l.quantity, l.amount, l.posted_at, st.display_name AS posted_by_name
    FROM bill_lines l JOIN visits v ON v.bill_id = l.bill_id JOIN hand_tags h ON h.id = v.tag_id
    JOIN staff st ON st.id = l.posted_by LEFT JOIN members m ON m.id = v.member_id
    WHERE l.source = 'therapist' AND l.status = 'active' AND l.technician_id IS NULL AND l.item_id IS NOT NULL AND v.status = 'open'
      AND v.store_id = ${currentStoreId()}
    ORDER BY l.posted_at, l.id`;
  // 8.1.15：组别、今天的排班、休假单，筛选用的类型与项目分类，叫号与主播报终端
  const groups = await groupNames(db);
  const schedule = await scheduleOn(db, today);
  const categories = await db<{ category: string }[]>`
    SELECT coalesce(nullif(category, ''), '其他') AS category FROM service_items WHERE technician_required AND active GROUP BY 1 ORDER BY min(sort_order), min(id)`;
  const board: BoardTechnician[] = [...techs.values()]
    .filter((t) => t.active || sessions.some((s) => s.technicianId === t.id))
    .map((t) => {
      const st = statuses.get(t.id) ?? offStatus;
      const mine = sessions.filter((s) => s.technicianId === t.id);
      const serving = mine.find((s) => s.status === 'serving');
      const first = serving ?? mine[0];
      const day = schedule.get(t.id);
      const leave = st.approvedLeave;
      return {
        ...t,
        state: st.ended && !first ? 'off' : st.state,
        shiftEnded: !!st.ended,
        retainedOnDuty: st.shiftResult === 'retained' && st.state === 'on',
        position: st.state === 'on' && !st.ended ? order.indexOf(t.id) + 1 : null,
        busy: first ? { sessionId: first.id, status: first.status } : null,
        waiting: mine.filter((s) => s.status === 'waiting').length,
        todayClocks: todayOf(t.id),
        rejectStreak: st.rejectStreak,
        groupName: t.groupId === null ? null : (groups.get(t.groupId) ?? null),
        shiftToday: st.dutyShift ?? day?.shift ?? null,
        restToday: st.dutyShift ? false : (day?.rest ?? false),
        approvedLeave: leave ? { id: leave.id, fromDate: leave.fromDate, toDate: leave.toDate, leaveType: leave.leaveType } : null,
      };
    });
  return {
    serverTime: at.toISOString(),
    businessDate: today,
    rules,
    techRules,
    technicians: board,
    sessions: sessions.map(({ memberName, guestLabel, spaceId, spaceCode, spaceName, ...s }) => ({
      ...s,
      space: spaceId !== null ? { id: spaceId, code: spaceCode!, displayName: spaceName! } : null,
      createdAt: new Date(s.createdAt).toISOString(),
      startedAt: s.startedAt ? new Date(s.startedAt).toISOString() : null,
      plannedEnd: s.startedAt ? new Date(new Date(s.startedAt).getTime() + s.minutes * 60_000).toISOString() : null,
      guest: memberName ?? (guestLabel || `${ZONE_LABELS[s.zone].title}散客`),
    })),
    pending: pending.map(({ memberName, guestLabel, ...p }) => ({ ...p, guest: memberName ?? (guestLabel || `${ZONE_LABELS[p.zone].title}散客`) })),
    today: {
      clocks: clocks.reduce((n, c) => n + c.clocks, 0),
      designated: clocks.filter((c) => c.callType === 'designated').reduce((n, c) => n + c.clocks, 0),
      rotation: clocks.filter((c) => c.callType === 'rotation').reduce((n, c) => n + c.clocks, 0),
    },
    kinds: await loadTechnicianKinds(db),
    categories: categories.map((c) => c.category),
    calls: (await recentCalls(db, at)).filter((c) => !statuses.get(c.technicianId)?.ended),
    announcer: await announcerClaim(db),
  };
}

const CALL = { designated: '点钟', rotation: '轮钟' } as const;

function eventText(kind: ClockEventKind, d: Record<string, unknown>): string {
  const s = (k: string) => (typeof d[k] === 'string' ? (d[k] as string) : '');
  switch (kind) {
    case 'dispatch':
      return `${s('tag')} ${s('item')} × ${d.clocks ?? 1}（${CALL[d.callType as CallType] ?? ''}）${s('room') ? `，房间 ${s('room')}` : ''}${d.via === 'frontdesk' ? '，前台挂账' : ''}${d.via === 'assign' ? '，前台已点、钟房补派' : ''}${d.booking ? '，按预约' : ''}${d.backfill ? '，补录纸质单' : ''}`;
    case 'transfer':
      return `${d.to ? `转给 ${s('to')}` : `从 ${s('from')} 转来`}（${s('sessionNo')}）${s('reason') ? `：${s('reason')}` : ''}`;
    case 'sign_in':
      return d.from === 'leave' ? `取消休假，上牌${s('reason') ? `：${s('reason')}` : ''}` : s('reason');
    case 'sign_out':
      return d.from === 'leave' ? `取消休假${s('reason') ? `：${s('reason')}` : ''}` : s('reason');
    case 'resume':
      return `复牌${s('suspendedReason') ? `（停牌原因：${s('suspendedReason')}）` : ''}${s('reason') ? `：${s('reason')}` : ''}`;
    case 'room':
      return d.to ? `${d.from ? `房间 ${s('from')} → ` : '选房间 '}${s('to')}` : `清掉房间 ${s('from')}`;
    case 'skip':
      return `轮到时跳过，派给 ${s('to')}${s('reason') ? `：${s('reason')}` : ''}`;
    case 'extend':
      return `加钟 × ${d.clocks ?? 1}（${CALL[d.callType as CallType] ?? ''}）`;
    case 'finish':
      return `${d.auto ? `自动下钟（${s('auto')}），` : ''}实际 ${d.minutes ?? '?'} 分钟（计划 ${d.planned ?? '?'} 分钟）`;
    default:
      return s('reason');
  }
}

export async function clockEvents(db: Db, date: string): Promise<ClockEvent[]> {
  const rows = await db<
    { id: number; createdAt: string; kind: ClockEventKind; techNo: string | null; techName: string | null; sessionNo: string | null; staffName: string; detail: Record<string, unknown> }[]
  >`
    SELECT e.id, e.created_at, e.kind, t.tech_no, t.name AS tech_name, s.session_no, st.display_name AS staff_name, e.detail
    FROM technician_events e LEFT JOIN technicians t ON t.id = e.technician_id LEFT JOIN technician_sessions s ON s.id = e.session_id
    JOIN staff st ON st.id = e.staff_id
    WHERE e.business_date = ${date} AND coalesce(t.store_id, 1) = ${currentStoreId()} ORDER BY e.id DESC LIMIT 500`;
  return rows.map((r) => ({
    id: r.id,
    at: new Date(r.createdAt).toISOString(),
    kind: r.kind,
    techNo: r.detail?.auto === 'shift_end' ? String(r.detail.techNo) : r.techNo,
    techName: r.techName,
    sessionNo: r.sessionNo,
    staffName: r.staffName,
    text: eventText(r.kind, r.detail ?? {}) || EVENT_KIND_LABELS[r.kind],
  }));
}

// ───────────────────────── 路由 ─────────────────────────

export const DispatchInput = z.object({
  clientKey: z.uuid('缺少有效的操作编号，请刷新页面后重试'),
  visitId: z.number().int().positive(),
  itemId: z.number().int().positive(),
  tier: z.enum(['standard', 'professional', 'premium']).optional(),
  quantity: z.number().int().min(1, '钟数至少为 1').max(9, '一次最多派 9 个钟'),
  technicianId: z.number().int().positive(),
  callType: z.enum(['designated', 'rotation']),
  startNow: z.boolean().default(true),
  skipReason: z.string().trim().max(100, '原因最多 100 字').optional(),
  /** 服务的房间（v0.7.16，可不选）；不带时与升级前的请求完全相同（幂等摘要不变） */
  spaceId: z
    .number()
    .int()
    .positive()
    .nullish()
    .transform((v) => v ?? undefined),
  /** 预约到店派钟（8.0.8，A04）；不带时与升级前的请求完全相同（幂等摘要不变） */
  bookingId: z
    .number()
    .int()
    .positive()
    .nullish()
    .transform((v) => v ?? undefined),
  expectedTotal: positiveCents('本次合计'),
});

export const ExtendInput = z.object({
  clientKey: z.uuid('缺少有效的操作编号，请刷新页面后重试'),
  quantity: z.number().int().min(1, '加钟至少 1 个').max(9, '一次最多加 9 个钟'),
  expectedTotal: positiveCents('本次合计'),
});

/**
 * 加钟要挂的那一条明细：同一位客人、同一个项目、同一个价格档（按钟单第一条明细）、原技师；上钟方式按规则（加钟记为点钟，或照原来的）。
 * 只读地核对钟单在上钟中——挂账的事务里锁住钟单以后还会再核对一次。钟房的加钟与房态中心的续钟共用
 */
export async function extensionLine(db: Db, sessionId: number, quantity: number, opts: { remapTier?: boolean } = {}) {
  const [s] = await db<{ visitId: number; itemId: number; technicianId: number; callType: CallType; status: string; tier: PriceTier | null }[]>`
    SELECT s.visit_id, s.item_id, s.technician_id, s.call_type, s.status,
           (SELECT l.tier FROM bill_lines l WHERE l.session_id = s.id ORDER BY l.id LIMIT 1) AS tier
    FROM technician_sessions s WHERE s.id = ${sessionId} AND s.store_id = ${currentStoreId()}`;
  if (!s) throw notFound('钟单不存在');
  if (s.status !== 'serving') throw conflict('SESSION_NOT_SERVING', '只有上钟中的钟单可以加钟');
  const rules = await loadClockroomRules(db);
  const callType: CallType = rules.extensionAsDesignated ? 'designated' : s.callType;
  // 上钟以后项目的价格档可能变了（全品类价目表把原有的双价项目换成「专业 / 优选」两档，PC28）：原来那一档没了的，
  // 「标准」改按「专业」加（价目表把专业价写在标准档上，同一个价），别的没了的不带档、按项目的默认档
  let tier = s.tier ?? undefined;
  if (tier && opts.remapTier !== false) {
    const tiers = new Set((await db<{ tier: PriceTier }[]>`SELECT tier FROM service_item_prices WHERE item_id = ${s.itemId}`).map((r) => r.tier));
    if (!tiers.has(tier)) tier = tier === 'standard' && tiers.has('professional') ? 'professional' : undefined;
  }
  return { visitId: Number(s.visitId), line: { itemId: Number(s.itemId), quantity, tier, technicianId: Number(s.technicianId), callType } };
}

export function registerClockroomRoutes(app: FastifyInstance, deps: Deps) {
  const { sql } = deps;
  registerShiftEndRule(app, deps);
  // 派钟、加钟要挂账：与前台挂账同一个入口（价格、技师、幂等的核对都在那里）
  const post = async () => (await import('./frontdesk/bills')).postCharges;

  // 看板：钟房与排位播报（回测整改 P03）共用同一份排位数据，只有排位播报的岗位也能看
  app.get('/api/clockroom', { preHandler: guardAny('technician.dispatch', 'technician.announce') }, async () => clockroomBoard(sql, deps));

  app.get('/api/clockroom/events', { preHandler: guard('technician.dispatch') }, async (req) => {
    const { date } = parse(z.object({ date: z.string().regex(ISO_DATE, '日期格式应为 YYYY-MM-DD').optional() }), req.query ?? {});
    return clockEvents(sql, date ?? (await businessDate(sql, deps, new Date())));
  });

  app.post('/api/clockroom/dispatch', { preHandler: guard('technician.dispatch', 'frontdesk.operate') }, async (req) => {
    const d = parse(DispatchInput, req.body);
    const postCharges = await post();
    await postCharges(
      deps,
      d.visitId,
      { clientKey: d.clientKey, lines: [{ itemId: d.itemId, quantity: d.quantity, tier: d.tier, technicianId: d.technicianId, callType: d.callType }], expectedTotal: d.expectedTotal },
      ctxOf(req),
      { session: { dispatch: { startNow: d.startNow, skipReason: d.skipReason, spaceId: d.spaceId, bookingId: d.bookingId } } },
    );
    return clockroomBoard(sql, deps);
  });

  app.get('/api/clockroom/spaces', { preHandler: guard('technician.dispatch') }, async () => clockSpaces(sql));
  app.post('/api/clockroom/sessions/:id/space', { preHandler: guard('technician.dispatch') }, async (req) => setSessionSpace(deps, parse(idParam, req.params).id, req.body, ctxOf(req)));

  app.post('/api/clockroom/sessions/:id/start', { preHandler: guard('technician.dispatch') }, async (req) => startSession(deps, parse(idParam, req.params).id, ctxOf(req)));
  app.post('/api/clockroom/sessions/:id/finish', { preHandler: guard('technician.dispatch') }, async (req) =>
    finishSession(deps, parse(idParam, req.params).id, ctxOf(req), req.body && typeof req.body === 'object' && 'spaceId' in req.body ? parse(RoomFinish, req.body) : undefined),
  );
  app.post('/api/clockroom/sessions/:id/void', { preHandler: guard('technician.dispatch', 'frontdesk.operate') }, async (req) =>
    voidSession(deps, parse(idParam, req.params).id, req.body, ctxOf(req)),
  );

  app.post('/api/clockroom/sessions/:id/extend', { preHandler: guard('technician.dispatch', 'frontdesk.operate') }, async (req) => {
    const { id } = parse(idParam, req.params);
    const e = parse(ExtendInput, req.body);
    const { PostInput, postChargesTx } = await import('./frontdesk/bills');
    // 操作编号的摘要按提交上来的（钟单、钟数、合计）算，不按查出来的明细算：价格档在两次提交之间变了（PC28，标准档换成专业档）
    // 原样重提照样认得出是同一笔（与房态中心续钟同一个做法）
    const requestHash = hashRequest({ op: 'session_extend', sessionId: id, quantity: e.quantity, expectedTotal: e.expectedTotal });
    // 升级前发出、没收到结果的原请求，编号记的是按当时明细算的摘要：对得上就原样当重提
    const [had] = await sql<{ opType: string; requestHash: string }[]>`SELECT op_type, request_hash FROM idempotency_keys WHERE key = ${e.clientKey}`;
    if (had && had.opType === 'bill_post' && had.requestHash !== requestHash) {
      for (const remapTier of [false, true]) {
        const x = await extensionLine(sql, id, e.quantity, { remapTier }).catch(() => null);
        if (!x) continue;
        const { clientKey: _k, ...payload } = parse(PostInput, { clientKey: e.clientKey, lines: [x.line], expectedTotal: e.expectedTotal });
        if (hashRequest({ visitId: x.visitId, ...payload }) === had.requestHash) return clockroomBoard(sql, deps);
      }
    }
    await runIdempotent(deps, { key: e.clientKey, opType: 'bill_post', requestHash }, async (tx) => {
      const x = await extensionLine(tx, id, e.quantity);
      const posted = await postChargesTx(
        tx,
        deps,
        x.visitId,
        parse(PostInput, { clientKey: e.clientKey, lines: [x.line], expectedTotal: e.expectedTotal }),
        { key: e.clientKey, requestHash, backfill: null },
        ctxOf(req),
        {
          session: { extendId: id },
        },
      );
      return posted.visitId;
    });
    return clockroomBoard(sql, deps);
  });

  // 8.0.8：待派钟补派（A01）、转钟（B05）
  app.post('/api/clockroom/lines/:id/assign', { preHandler: guard('technician.dispatch', 'frontdesk.operate') }, async (req) => assignLine(deps, parse(idParam, req.params).id, req.body, ctxOf(req)));
  app.post('/api/clockroom/sessions/:id/transfer', { preHandler: guard('technician.dispatch', 'frontdesk.operate') }, async (req) =>
    transferSession(deps, parse(idParam, req.params).id, req.body, ctxOf(req)),
  );

  app.post('/api/clockroom/technicians/:id/state', { preHandler: guard('technician.dispatch') }, async (req) => changeState(deps, parse(idParam, req.params).id, req.body, ctxOf(req)));
  app.post('/api/clockroom/sign-in-all', { preHandler: guard('technician.dispatch') }, async (req) => signInAll(deps, ctxOf(req)));

  // 8.1.15 排位播报：手动叫号、登记主播报终端（接管、放下、报到）；回测整改 P03 起是单独的页面与权限，钟房的岗位照旧能叫号
  const announce = guardAny('technician.dispatch', 'technician.announce');
  app.post('/api/clockroom/calls', { preHandler: announce }, async (req) => callTechnician(deps, req.body, ctxOf(req)));
  app.post('/api/clockroom/announcer', { preHandler: announce }, async (req) => {
    await setAnnouncer(deps, req.body, ctxOf(req));
    return clockroomBoard(sql, deps);
  });
}
