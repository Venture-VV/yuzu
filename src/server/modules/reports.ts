// 数据看板（v0.6.0）：经营总览（任选时段、环比）、会员总览、今日值班数据。只读汇总，口径与日结一致。

import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { businessDateOf } from '@shared/business-date';
import { PRICE_TIER_LABELS } from '@shared/catalog';
import { shiftDate } from '@shared/labels';
import { channelLabel } from '@shared/members';
import { gradeLabel } from '@shared/membership';
import { can } from '@shared/permissions';
import {
  departmentItemTable,
  MAX_REPORT_DAYS,
  sharePercent,
  type DepartmentItem,
  type DepartmentRevenue,
  type DutyExtras,
  type ExecutiveReport,
  type MemberBrief,
  type MembersReport,
  type PeriodKpis,
} from '@shared/reports';
import type { RoomBoardStatus, RoomsReport } from '@shared/rooms';
import { canManageTechnicianPerformance } from '@shared/technician-access';
import { readSnapshot, type Db } from '../db';
import { guard } from '../auth/guard';
import { writeAudit } from '../lib/audit';
import { toCsv, CSV_TYPE, attachment, csvReply } from '../lib/csv';
import type { Deps } from '../lib/context';
import { badRequest, forbidden } from '../lib/errors';
import { dateSchema, parse } from '../lib/validate';
import { loadMembershipRules } from './membership';
import { loadSettings } from './settings';
import { loadTechnicians, technicianReport, withoutCommission } from './technicians';
import { technicianPerformance } from './technician-performance';
import { settledTechnicianLines, withCommission } from './commission';
import { storeIn } from '../lib/store-context';
import { withReportScope } from './stores';

export interface Clock {
  tz: string;
  startHour: number;
}

/** 某个时间戳所属的营业日（SQL 片段） */
const bizDate = (db: Db, col: string, c: Clock) => db`((${db(col)} AT TIME ZONE ${c.tz}) - make_interval(hours => ${c.startHour}))::date`;

const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1;

async function periodKpis(db: Db, from: string, to: string, c: Clock): Promise<PeriodKpis> {
  const [r] = await db<Omit<PeriodKpis, 'net' | 'perGuest'>[]>`
    SELECT
      (SELECT coalesce(sum(total_amount) FILTER (WHERE business_date BETWEEN ${from} AND ${to}), 0)
              - coalesce(sum(total_amount) FILTER (WHERE void_business_date BETWEEN ${from} AND ${to}), 0)
       FROM checkouts WHERE (business_date BETWEEN ${from} AND ${to} OR void_business_date BETWEEN ${from} AND ${to}) AND ${storeIn(db, 'store_id')}) AS receivable,
      (SELECT coalesce(sum(p.amount) FILTER (WHERE c.business_date BETWEEN ${from} AND ${to}), 0)
              - coalesce(sum(p.amount) FILTER (WHERE c.void_business_date BETWEEN ${from} AND ${to}), 0)
       FROM checkout_payments p JOIN checkouts c ON c.id = p.checkout_id
       WHERE p.method = 'discount' AND (c.business_date BETWEEN ${from} AND ${to} OR c.void_business_date BETWEEN ${from} AND ${to}) AND ${storeIn(db, 'c.store_id')}) AS discount,
      -- 券抵扣与退款单（v0.7.20）：券抵扣随结账单（反结账冲回），退款单按退款的营业日（作废的不算）
      (SELECT coalesce(sum(p.amount) FILTER (WHERE c.business_date BETWEEN ${from} AND ${to}), 0)
              - coalesce(sum(p.amount) FILTER (WHERE c.void_business_date BETWEEN ${from} AND ${to}), 0)
       FROM checkout_payments p JOIN checkouts c ON c.id = p.checkout_id
       WHERE p.method = 'store_coupon' AND (c.business_date BETWEEN ${from} AND ${to} OR c.void_business_date BETWEEN ${from} AND ${to}) AND ${storeIn(db, 'c.store_id')}) AS coupon,
      -- 会员折扣（v0.7.25）：口径同券抵扣
      (SELECT coalesce(sum(p.amount) FILTER (WHERE c.business_date BETWEEN ${from} AND ${to}), 0)
              - coalesce(sum(p.amount) FILTER (WHERE c.void_business_date BETWEEN ${from} AND ${to}), 0)
       FROM checkout_payments p JOIN checkouts c ON c.id = p.checkout_id
       WHERE p.method = 'member_discount' AND (c.business_date BETWEEN ${from} AND ${to} OR c.void_business_date BETWEEN ${from} AND ${to}) AND ${storeIn(db, 'c.store_id')}) AS member_discount,
      (SELECT coalesce(sum(amount), 0) FROM refunds WHERE status = 'completed' AND business_date BETWEEN ${from} AND ${to} AND ${storeIn(db, 'store_id')}) AS refund,
      -- 结账客人、结账单、储值消费与日结同一营业口径（v0.7.1）：时段内结的计正数、时段内反结账 / 撤销的计负数
      -- 结账客人按人数：手牌每位 1 人，桌台按开台人数（餐饮第二步）
      (SELECT coalesce(sum(cb.guests) FILTER (WHERE c.business_date BETWEEN ${from} AND ${to}), 0)
              - coalesce(sum(cb.guests) FILTER (WHERE c.void_business_date BETWEEN ${from} AND ${to}), 0)
       FROM checkout_bills cb JOIN checkouts c ON c.id = cb.checkout_id
       WHERE (c.business_date BETWEEN ${from} AND ${to} OR c.void_business_date BETWEEN ${from} AND ${to}) AND ${storeIn(db, 'c.store_id')})::int AS guests,
      (SELECT count(*) FILTER (WHERE business_date BETWEEN ${from} AND ${to}) - count(*) FILTER (WHERE void_business_date BETWEEN ${from} AND ${to})
       FROM checkouts WHERE (business_date BETWEEN ${from} AND ${to} OR void_business_date BETWEEN ${from} AND ${to}) AND ${storeIn(db, 'store_id')})::int AS checkouts,
      (SELECT coalesce(sum(paid_amount), 0) FROM recharges WHERE business_date BETWEEN ${from} AND ${to} AND ${storeIn(db, 'store_id')}) AS recharge_paid,
      (SELECT count(*) FROM recharges WHERE business_date BETWEEN ${from} AND ${to} AND ${storeIn(db, 'store_id')})::int AS recharge_count,
      -- 储值退回（v0.7.26）：退的本金，与充值并列（不是营业额）
      (SELECT coalesce(sum(principal), 0) FROM member_refunds WHERE business_date BETWEEN ${from} AND ${to} AND ${storeIn(db, 'store_id')})::bigint AS member_refund,
      (SELECT count(*) FROM member_refunds WHERE business_date BETWEEN ${from} AND ${to} AND ${storeIn(db, 'store_id')})::int AS member_refund_count,
      ((SELECT coalesce(sum(total_amount), 0) FROM consumptions WHERE business_date BETWEEN ${from} AND ${to} AND ${storeIn(db, 'store_id')})
        - (SELECT coalesce(sum(principal_amount + bonus_amount), 0) FROM reversals WHERE business_date BETWEEN ${from} AND ${to} AND ${storeIn(db, 'store_id')})) AS wallet_consumed,
      (SELECT count(*) FROM members WHERE ${bizDate(db, 'created_at', c)} BETWEEN ${from} AND ${to})::int AS new_members`;
  const net = r!.receivable - r!.discount - r!.coupon - r!.memberDiscount - r!.refund;
  return { ...r!, net, perGuest: r!.guests ? Math.round(net / r!.guests) : 0 };
}

/**
 * 部门（项目分类）与项目：结账时记下的快照（v0.7.6，与对账包的部门参考表同一口径；以后改价目、改分类不影响已结的单），
 * 时段内结的计正数、反结账的计负数。discount 是分摊到这一项的优惠 / 免单与券抵扣；
 * refund 是时段内退款单退的金额（v0.7.20，按退款的营业日，作废的不算），份数减去退的份数
 */
async function itemLines(db: Db, from: string, to: string) {
  return db<{ category: string; name: string; quantity: number; amount: number; discount: number; refund: number }[]>`
    WITH k AS (
      SELECT id, 1 AS sign FROM checkouts WHERE business_date BETWEEN ${from} AND ${to} AND ${storeIn(db, 'store_id')}
      UNION ALL
      SELECT id, -1 FROM checkouts WHERE void_business_date BETWEEN ${from} AND ${to} AND ${storeIn(db, 'store_id')}
    ),
    x AS (
      SELECT ci.category, ci.name, k.sign * ci.quantity AS quantity, k.sign * ci.amount AS amount, k.sign * ci.discount AS discount, 0::bigint AS refund
      FROM k JOIN checkout_items ci ON ci.checkout_id = k.id
      UNION ALL
      SELECT ri.category, ri.name, -ri.quantity, 0, 0, ri.amount
      FROM refund_items ri JOIN refunds r ON r.id = ri.refund_id
      WHERE r.status = 'completed' AND r.business_date BETWEEN ${from} AND ${to} AND ${storeIn(db, 'r.store_id')}
    )
    SELECT category, name, sum(quantity)::int AS quantity, sum(amount)::bigint AS amount, sum(discount)::bigint AS discount, sum(refund)::bigint AS refund
    FROM x
    GROUP BY 1, 2
    HAVING sum(quantity) <> 0 OR sum(amount) <> 0 OR sum(discount) <> 0 OR sum(refund) <> 0`;
}

function byCategory(lines: { category: string; quantity: number; amount: number; discount: number; refund: number }[]) {
  const map = new Map<string, DepartmentRevenue>();
  for (const l of lines) {
    const x = map.get(l.category) ?? { category: l.category, quantity: 0, amount: 0, discount: 0, refund: 0 };
    x.quantity += l.quantity;
    x.amount += l.amount;
    x.discount += l.discount;
    x.refund += l.refund;
    map.set(l.category, x);
  }
  return [...map.values()].sort((a, b) => b.amount - a.amount);
}

export async function executiveReport(db: Db, from: string, to: string, c: Clock): Promise<ExecutiveReport> {
  const days = daysBetween(from, to);
  const prevTo = shiftDate(from, -1);
  const prevFrom = shiftDate(prevTo, -(days - 1));
  const kpis = await periodKpis(db, from, to, c);
  const prev = await periodKpis(db, prevFrom, prevTo, c);
  const trend = await db<ExecutiveReport['trend']>`
    WITH d AS (SELECT generate_series(${from}::date, ${to}::date, interval '1 day')::date AS date),
    rec AS (
      SELECT business_date AS date, sum(total_amount) AS amount FROM checkouts WHERE business_date BETWEEN ${from} AND ${to} AND ${storeIn(db, 'store_id')} GROUP BY 1
      UNION ALL
      SELECT void_business_date, -sum(total_amount) FROM checkouts WHERE void_business_date BETWEEN ${from} AND ${to} AND ${storeIn(db, 'store_id')} GROUP BY 1
    ),
    dis AS (
      -- 优惠 / 免单、券抵扣（v0.7.20）、会员折扣（v0.7.25），以及退款单（按退款的营业日）都从净营业额里减
      SELECT c.business_date AS date, sum(p.amount) AS amount FROM checkout_payments p JOIN checkouts c ON c.id = p.checkout_id
      WHERE p.method IN ('discount', 'store_coupon', 'member_discount') AND c.business_date BETWEEN ${from} AND ${to} AND ${storeIn(db, 'c.store_id')} GROUP BY 1
      UNION ALL
      SELECT c.void_business_date, -sum(p.amount) FROM checkout_payments p JOIN checkouts c ON c.id = p.checkout_id
      WHERE p.method IN ('discount', 'store_coupon', 'member_discount') AND c.void_business_date BETWEEN ${from} AND ${to} AND ${storeIn(db, 'c.store_id')} GROUP BY 1
      UNION ALL
      SELECT business_date, sum(amount) FROM refunds WHERE status = 'completed' AND business_date BETWEEN ${from} AND ${to} AND ${storeIn(db, 'store_id')} GROUP BY 1
    ),
    g AS (
      SELECT c.business_date AS date, sum(cb.guests) AS n FROM checkout_bills cb JOIN checkouts c ON c.id = cb.checkout_id
      WHERE c.business_date BETWEEN ${from} AND ${to} AND ${storeIn(db, 'c.store_id')} GROUP BY 1
      UNION ALL
      SELECT c.void_business_date, -sum(cb.guests) FROM checkout_bills cb JOIN checkouts c ON c.id = cb.checkout_id
      WHERE c.void_business_date BETWEEN ${from} AND ${to} AND ${storeIn(db, 'c.store_id')} GROUP BY 1
    ),
    r AS (SELECT business_date AS date, sum(paid_amount) AS amount FROM recharges WHERE business_date BETWEEN ${from} AND ${to} AND ${storeIn(db, 'store_id')} GROUP BY 1)
    SELECT to_char(d.date, 'YYYY-MM-DD') AS date,
           (coalesce((SELECT sum(amount) FROM rec WHERE rec.date = d.date), 0) - coalesce((SELECT sum(amount) FROM dis WHERE dis.date = d.date), 0))::bigint AS net,
           coalesce((SELECT sum(n) FROM g WHERE g.date = d.date), 0)::int AS guests,
           coalesce((SELECT amount FROM r WHERE r.date = d.date), 0)::bigint AS recharge_paid
    FROM d ORDER BY d.date`;
  // 收款构成、门票与日结同一营业口径：时段内结的计正数、时段内反结账的计负数（v0.7.1，测试会话 PR #15 问题 2）
  const inRange = (col: string) => db`${db(col)} BETWEEN ${from} AND ${to}`;
  // 退款单（v0.7.20）按退款方式冲减（按退款的营业日）
  const byMethod = await db<ExecutiveReport['byMethod']>`
    WITH x AS (
      SELECT p.method, (coalesce(sum(p.amount) FILTER (WHERE ${inRange('c.business_date')}), 0)
                        - coalesce(sum(p.amount) FILTER (WHERE ${inRange('c.void_business_date')}), 0))::bigint AS amount
      FROM checkout_payments p JOIN checkouts c ON c.id = p.checkout_id
      WHERE (${inRange('c.business_date')} OR ${inRange('c.void_business_date')}) AND ${storeIn(db, 'c.store_id')}
      GROUP BY p.method
      UNION ALL
      SELECT p.method, -sum(p.amount)::bigint FROM refund_payments p JOIN refunds r ON r.id = p.refund_id
      WHERE r.status = 'completed' AND ${inRange('r.business_date')} AND ${storeIn(db, 'r.store_id')} GROUP BY p.method
    )
    SELECT method, sum(amount)::bigint AS amount FROM x GROUP BY method HAVING sum(amount) <> 0 ORDER BY amount DESC`;
  const tickets = await db<ExecutiveReport['tickets']>`
    SELECT cb.ticket_name AS name,
           (count(*) FILTER (WHERE ${inRange('c.business_date')}) - count(*) FILTER (WHERE ${inRange('c.void_business_date')}))::int AS count,
           (coalesce(sum(cb.ticket_amount) FILTER (WHERE ${inRange('c.business_date')}), 0)
             - coalesce(sum(cb.ticket_amount) FILTER (WHERE ${inRange('c.void_business_date')}), 0))::bigint AS amount
    FROM checkout_bills cb JOIN checkouts c ON c.id = cb.checkout_id
    WHERE (${inRange('c.business_date')} OR ${inRange('c.void_business_date')}) AND cb.ticket_name IS NOT NULL AND ${storeIn(db, 'c.store_id')}
    GROUP BY cb.ticket_name
    HAVING count(*) FILTER (WHERE ${inRange('c.business_date')}) <> count(*) FILTER (WHERE ${inRange('c.void_business_date')})
        OR coalesce(sum(cb.ticket_amount) FILTER (WHERE ${inRange('c.business_date')}), 0) <> coalesce(sum(cb.ticket_amount) FILTER (WHERE ${inRange('c.void_business_date')}), 0)
    ORDER BY count DESC`;
  const lines = await itemLines(db, from, to);
  // 部门 × 项目明细（8.0.15）：就是这一份 lines，排好序给页面（分组、小计、占比由 departmentItemTable 算，页面与 CSV 共用）
  const items: DepartmentItem[] = departmentItemTable(lines).groups.flatMap((g) => g.items.map(({ net: _net, share: _share, ...i }) => i));
  const arrivals = await db<ExecutiveReport['arrivals']>`
    SELECT extract(hour FROM checked_in_at AT TIME ZONE ${c.tz})::int AS hour, count(*)::int AS count
    FROM visits WHERE business_date BETWEEN ${from} AND ${to} AND status <> 'cancelled' AND ${storeIn(db, 'store_id')}
    GROUP BY 1 ORDER BY 1`;
  return {
    from,
    to,
    days,
    prevFrom,
    prevTo,
    kpis,
    prev,
    trend,
    byMethod,
    tickets,
    departments: byCategory(lines),
    topItems: lines
      .filter((l) => l.category !== '门票' && l.amount > 0)
      .sort((a, b) => b.amount - a.amount)
      .slice(0, 10),
    items,
    arrivals,
  };
}

const csvYuan = (c: number) => `${c < 0 ? '-' : ''}${Math.trunc(Math.abs(c) / 100)}.${String(Math.abs(c) % 100).padStart(2, '0')}`;

/**
 * 部门项目明细的 CSV（8.0.15，docs/ORDERS_V8015.md 第 3 节）：一行一个项目，每个部门后面一行小计，最后一行合计；
 * 再下面两行是对照用的应收与净营业额（与经营总览上面的数同一次查询），合计行与它们应当一分不差。
 */
export async function departmentItemsCsv(db: Db, from: string, to: string, c: Clock): Promise<{ csv: string; rows: number }> {
  const table = departmentItemTable(await itemLines(db, from, to));
  const kpis = await periodKpis(db, from, to, c);
  const line = (category: string, name: string, x: { quantity: number; amount: number; discount: number; refund: number; net: number }, share: string) => [
    category,
    name,
    x.quantity,
    csvYuan(x.amount),
    share,
    csvYuan(x.discount),
    csvYuan(x.refund),
    csvYuan(x.net),
  ];
  const rows: (string | number)[][] = [['部门', '项目', '销售数量', '销售金额（应收，元）', '占该部门金额比', '优惠（元）', '退款（元）', '净额（元）']];
  let count = 0;
  for (const g of table.groups) {
    for (const i of g.items) {
      rows.push(line(g.category, i.name, i, sharePercent(i.share)));
      count += 1;
    }
    rows.push(line(g.category, '小计', g, sharePercent(g.amount > 0 ? 1 : null)));
  }
  rows.push(line('合计', '', table.total, ''));
  rows.push([`对照：应收（${from} 至 ${to}）`, '', '', csvYuan(kpis.receivable), '', '', '', '']);
  rows.push([`对照：净营业额（${from} 至 ${to}）`, '', '', '', '', '', '', csvYuan(kpis.net)]);
  return { csv: toCsv(rows), rows: count };
}

const MEMBER_BRIEF = (db: Db) => db`
  m.id, m.member_no, m.name, right(m.phone, 4) AS phone_tail, m.principal_balance + m.bonus_balance AS balance,
  (SELECT max(le.created_at) FROM ledger_entries le WHERE le.member_id = m.id) AS last_activity_at`;

export async function membersReport(db: Db, from: string, to: string, c: Clock): Promise<MembersReport> {
  const settings = await loadSettings(db);
  const rules = await loadMembershipRules(db);
  const [t] = await db<MembersReport['totals'][]>`
    SELECT count(*)::int AS members, count(*) FILTER (WHERE principal_balance + bonus_balance > 0)::int AS with_balance,
           coalesce(sum(principal_balance), 0) AS principal, coalesce(sum(bonus_balance), 0) AS bonus,
           count(*) FILTER (WHERE status = 'frozen')::int AS frozen
    FROM members`;
  const [a] = await db<MembersReport['activity'][]>`
    WITH x AS (
      SELECT m.principal_balance + m.bonus_balance AS balance, (SELECT max(le.created_at) FROM ledger_entries le WHERE le.member_id = m.id) AS last_at
      FROM members m WHERE m.principal_balance + m.bonus_balance > 0
    )
    SELECT count(*) FILTER (WHERE last_at >= now() - interval '30 days')::int AS active30,
           count(*) FILTER (WHERE last_at < now() - interval '30 days' AND last_at >= now() - interval '90 days')::int AS active90,
           count(*) FILTER (WHERE last_at IS NULL OR last_at < now() - interval '90 days')::int AS dormant,
           coalesce(sum(balance) FILTER (WHERE last_at IS NULL OR last_at < now() - interval '90 days'), 0) AS dormant_balance
    FROM x`;
  const [p] = await db<MembersReport['period'][]>`
    SELECT (SELECT count(*) FROM members WHERE ${bizDate(db, 'created_at', c)} BETWEEN ${from} AND ${to})::int AS new_members,
           (SELECT coalesce(sum(paid_amount), 0) FROM recharges WHERE business_date BETWEEN ${from} AND ${to} AND ${storeIn(db, 'store_id')}) AS recharge_paid,
           (SELECT count(*) FROM recharges WHERE business_date BETWEEN ${from} AND ${to} AND ${storeIn(db, 'store_id')})::int AS recharge_count,
           (SELECT count(DISTINCT member_id) FROM recharges WHERE business_date BETWEEN ${from} AND ${to} AND ${storeIn(db, 'store_id')})::int AS recharge_members,
           (SELECT coalesce(sum(principal), 0) FROM member_refunds WHERE business_date BETWEEN ${from} AND ${to} AND ${storeIn(db, 'store_id')})::bigint AS member_refund,
           (SELECT count(*) FROM member_refunds WHERE business_date BETWEEN ${from} AND ${to} AND ${storeIn(db, 'store_id')})::int AS member_refund_count,
           (SELECT coalesce(sum(total_amount), 0) FROM consumptions WHERE business_date BETWEEN ${from} AND ${to} AND ${storeIn(db, 'store_id')} AND status = 'completed') AS wallet_consumed,
           (SELECT count(DISTINCT member_id) FROM consumptions WHERE business_date BETWEEN ${from} AND ${to} AND ${storeIn(db, 'store_id')} AND status = 'completed')::int AS consume_members`;
  const channelRows = await db<{ channel: string | null; total: number; fresh: number }[]>`
    SELECT channel, count(*)::int AS total,
           count(*) FILTER (WHERE ${bizDate(db, 'created_at', c)} BETWEEN ${from} AND ${to})::int AS fresh
    FROM members GROUP BY channel`;
  const label = (key: string | null) => channelLabel(settings.memberChannels, key) ?? '未登记';
  const channels = (pick: 'total' | 'fresh') =>
    channelRows
      .filter((r) => r[pick] > 0)
      .map((r) => ({ channel: r.channel, label: label(r.channel), count: r[pick] }))
      .sort((x, y) => y.count - x.count);

  // 档级分布（会员体系 v2：档级存在会员一行上；19 个状态的分布见后台「会员体系」看板）
  const gradeRows = await db<{ grade: number; count: number; balance: number }[]>`
    SELECT grade, count(*)::int AS count, coalesce(sum(principal_balance + bonus_balance), 0) AS balance FROM members GROUP BY grade`;
  const levels = rules.grades.map((g, i) => {
    const r = gradeRows.find((x) => x.grade === i);
    return { level: i, name: `L${i} ${g.name}`, count: r?.count ?? 0, balance: Number(r?.balance ?? 0) };
  });

  const withLevel = async (rows: (Omit<MemberBrief, 'levelName'> & Record<string, unknown>)[]) => {
    if (!rows.length) return [];
    const lv = await db<{ id: number; grade: number; tier: number | null }[]>`SELECT id, grade, tier FROM members WHERE id IN ${db(rows.map((r) => r.id))}`;
    const map = new Map(lv.map((x) => [x.id, gradeLabel(rules, x.grade, x.tier)]));
    return rows.map((r) => ({ ...r, levelName: map.get(r.id) ?? '' }));
  };
  const topBalance = await withLevel(await db`SELECT ${MEMBER_BRIEF(db)} FROM members m WHERE m.principal_balance + m.bonus_balance > 0 ORDER BY balance DESC, m.id LIMIT 10`);
  const topRecharge = (await withLevel(
    await db`
      SELECT ${MEMBER_BRIEF(db)}, x.paid FROM (
        SELECT member_id, sum(paid_amount) AS paid FROM recharges WHERE business_date BETWEEN ${from} AND ${to} AND ${storeIn(db, 'store_id')} GROUP BY member_id
      ) x JOIN members m ON m.id = x.member_id ORDER BY x.paid DESC, m.id LIMIT 10`,
  )) as (MemberBrief & { paid: number })[];
  const dormantList = await withLevel(
    await db`
      SELECT * FROM (SELECT ${MEMBER_BRIEF(db)} FROM members m WHERE m.principal_balance + m.bonus_balance > 0) x
      WHERE last_activity_at IS NULL OR last_activity_at < now() - interval '90 days'
      ORDER BY balance DESC, id LIMIT 10`,
  );
  const [bx] = await db<MembersReport['bonusExpiring'][]>`
    SELECT coalesce(sum(remaining), 0) AS amount, count(DISTINCT member_id)::int AS members
    FROM bonus_lots WHERE remaining > 0 AND expires_at IS NOT NULL AND expires_at < now() + interval '30 days'`;
  return {
    from,
    to,
    totals: t!,
    activity: a!,
    period: p!,
    newByChannel: channels('fresh'),
    allByChannel: channels('total'),
    levels: [...levels.values()],
    topBalance: topBalance as MemberBrief[],
    topRecharge,
    dormantList: dormantList as MemberBrief[],
    bonusExpiring: bx!,
  };
}

/** 今日看板的值班数据：分时结账与接待、部门构成、在店最久的客人（在店客人只给能看前台的岗位） */
export async function dutyExtras(db: Db, today: string, c: Clock, opts: { inStore: boolean } = { inStore: true }): Promise<DutyExtras> {
  const rows = await db<{ hour: number; checkouts: number; arrivals: number }[]>`
    SELECT h AS hour,
           (SELECT count(*) FROM checkouts WHERE business_date = ${today} AND status = 'completed' AND ${storeIn(db, 'store_id')}
              AND extract(hour FROM created_at AT TIME ZONE ${c.tz}) = h)::int AS checkouts,
           (SELECT count(*) FROM visits WHERE business_date = ${today} AND status <> 'cancelled' AND ${storeIn(db, 'store_id')}
              AND extract(hour FROM checked_in_at AT TIME ZONE ${c.tz}) = h)::int AS arrivals
    FROM generate_series(0, 23) h ORDER BY h`;
  // 按营业日的顺序排（从切换时刻起），例如 06 点切换时 06、07 … 23、00 … 05
  const hourly = [...rows.slice(c.startHour), ...rows.slice(0, c.startHour)];
  const longStays = opts.inStore
    ? await db<NonNullable<DutyExtras['longStays']>>`
        SELECT v.id AS visit_id, t.code AS tag_code, coalesce(m.name, nullif(v.guest_label, ''), '散客') AS guest, v.checked_in_at, b.amount_cents
        FROM visits v JOIN hand_tags t ON t.id = v.tag_id JOIN bills b ON b.id = v.bill_id LEFT JOIN members m ON m.id = v.member_id
        WHERE v.status = 'open' AND ${storeIn(db, 'v.store_id')} ORDER BY v.checked_in_at, v.id LIMIT 8`
    : null;
  return { hourly, departments: byCategory(await itemLines(db, today, today)), longStays };
}

const PeriodQuery = z.object({ from: dateSchema('开始日期'), to: dateSchema('结束日期') });

/** 门店时区与营业日切换时刻，以及此刻的营业日（看板、ERP 营业数据共用） */
/** 看板「客房」（S7）：此刻的房态与押金；时段内的入住、挂的晚数 / 段数、房费营业额（结账口径，与部门参考表同一口径）与押金 */
export async function roomsReport(db: Db, from: string, to: string): Promise<RoomsReport> {
  const status = await db<{ housekeeping: string; occupied: boolean }[]>`
    SELECT r.housekeeping, EXISTS (SELECT 1 FROM room_stays s WHERE s.room_id = r.id AND s.status = 'open') AS occupied FROM rooms r WHERE r.active AND ${storeIn(db, 'r.store_id')}`;
  const counts: Record<RoomBoardStatus, number> = { vacant: 0, occupied: 0, dirty: 0, maintenance: 0 };
  for (const r of status) counts[r.occupied ? 'occupied' : r.housekeeping === 'clean' ? 'vacant' : (r.housekeeping as RoomBoardStatus)] += 1;
  const [held] = await db<{ amount: number }[]>`
    SELECT coalesce(sum(CASE WHEN d.kind = 'receive' THEN d.amount ELSE -d.amount END), 0) AS amount
    FROM room_deposits d JOIN room_stays s ON s.id = d.stay_id WHERE s.status = 'open' AND ${storeIn(db, 's.store_id')}`;
  // 房费营业额：每张结账单结账那一刻的房费明细，时段内结的计正数、反结账的计负数
  const revenueRows = await db<{ date: string; kind: string; quantity: number; amount: number }[]>`
    WITH k AS (
      SELECT id, created_at, business_date AS d, 1 AS sign FROM checkouts WHERE business_date BETWEEN ${from} AND ${to} AND ${storeIn(db, 'store_id')}
      UNION ALL
      SELECT id, created_at, void_business_date, -1 FROM checkouts WHERE void_business_date BETWEEN ${from} AND ${to} AND ${storeIn(db, 'store_id')}
    )
    SELECT k.d AS date, rc.kind, sum(k.sign * l.quantity)::int AS quantity, sum(k.sign * l.amount)::bigint AS amount
    FROM k JOIN checkout_bills cb ON cb.checkout_id = k.id
    JOIN bill_lines l ON l.bill_id = cb.bill_id AND l.source = 'room' AND l.posted_at <= k.created_at AND (l.voided_at IS NULL OR l.voided_at > k.created_at)
    JOIN room_stay_charges rc ON rc.line_id = l.id
    GROUP BY 1, 2`;
  const stays = await db<{ date: string; checkins: number }[]>`
    SELECT business_date AS date, count(*)::int AS checkins FROM room_stays
    WHERE business_date BETWEEN ${from} AND ${to} AND status <> 'cancelled' AND ${storeIn(db, 'store_id')} GROUP BY 1`;
  const nightRows = await db<{ date: string; nights: number }[]>`
    SELECT c.night_date AS date, count(*)::int AS nights FROM room_stay_charges c JOIN bill_lines l ON l.id = c.line_id
    JOIN room_stays rs ON rs.id = c.stay_id AND ${storeIn(db, 'rs.store_id')}
    WHERE c.kind = 'night' AND l.status = 'active' AND c.night_date BETWEEN ${from} AND ${to} GROUP BY 1`;
  const [blocks] = await db<{ n: number }[]>`
    SELECT count(*)::int AS n FROM room_stay_charges c JOIN bill_lines l ON l.id = c.line_id
    JOIN room_stays rs ON rs.id = c.stay_id AND ${storeIn(db, 'rs.store_id')}
    WHERE c.kind = 'block' AND l.status = 'active' AND l.business_date BETWEEN ${from} AND ${to}`;
  const [dep] = await db<{ received: number; refunded: number }[]>`
    SELECT coalesce(sum(amount) FILTER (WHERE kind = 'receive'), 0) AS received,
           coalesce(sum(amount) FILTER (WHERE kind = 'refund'), 0) AS refunded
    FROM room_deposits WHERE business_date BETWEEN ${from} AND ${to} AND stay_id IN (SELECT id FROM room_stays WHERE ${storeIn(db, 'store_id')})`;
  const KIND_NAMES: Record<string, string> = { night: '房费（全天房）', half_day: '超时半天', block: '钟点房' };
  const byKind = ['night', 'half_day', 'block'].flatMap((kind) => {
    const rows = revenueRows.filter((r) => r.kind === kind);
    const quantity = rows.reduce((t, r) => t + r.quantity, 0);
    const amount = rows.reduce((t, r) => t + r.amount, 0);
    return quantity || amount ? [{ name: KIND_NAMES[kind]!, quantity, amount }] : [];
  });
  const total = byKind.reduce((t, r) => t + r.amount, 0);
  const night = byKind.find((r) => r.name === KIND_NAMES.night);
  const days: RoomsReport['days'] = [];
  for (let d = from; d <= to; d = shiftDate(d, 1)) {
    days.push({
      date: d,
      checkins: stays.find((x) => x.date === d)?.checkins ?? 0,
      nights: nightRows.find((x) => x.date === d)?.nights ?? 0,
      revenue: revenueRows.filter((x) => x.date === d).reduce((t, x) => t + x.amount, 0),
    });
  }
  return {
    from,
    to,
    now: { counts, rooms: status.length, depositHeld: held!.amount },
    checkins: stays.reduce((t, x) => t + x.checkins, 0),
    nights: nightRows.reduce((t, x) => t + x.nights, 0),
    blocks: blocks!.n,
    revenue: { total, byKind },
    averageRate: night && night.quantity > 0 ? Math.round(night.amount / night.quantity) : null,
    deposits: dep!,
    days,
  };
}

export async function reportClock(deps: Deps): Promise<{ c: Clock; today: string }> {
  const s = await loadSettings(deps.sql);
  const c: Clock = { tz: deps.config.timezone, startHour: s.businessDayStartHour };
  return { c, today: businessDateOf(new Date(), c.tz, c.startHour) };
}

const realDate = (d: string) => !Number.isNaN(Date.parse(`${d}T00:00:00Z`)) && new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d;

/** 任选时段的查询参数：日期真实存在、开始不晚于结束、结束不晚于今天的营业日、不超过 MAX_REPORT_DAYS 天 */
export function reportPeriod(q: unknown, today: string) {
  const { from, to } = parse(PeriodQuery, q);
  if (!realDate(from) || !realDate(to)) throw badRequest('日期不正确');
  if (from > to) throw badRequest('开始日期不能晚于结束日期');
  if (to > today) throw badRequest('结束日期不能晚于今天的营业日');
  if (daysBetween(from, to) > MAX_REPORT_DAYS) throw badRequest(`一次最多看 ${MAX_REPORT_DAYS} 天`);
  return { from, to };
}

export function registerDashboardReportRoutes(app: FastifyInstance, deps: Deps) {
  const clockAndToday = () => reportClock(deps);
  const period = reportPeriod;

  app.get('/api/reports/executive', { preHandler: guard('report.executive') }, async (req) => {
    const { c, today } = await clockAndToday();
    const { from, to } = period(req.query, today);
    return withReportScope(deps.sql, req, () => readSnapshot(deps.sql, (tx) => executiveReport(tx, from, to, c)));
  });

  // 部门项目明细的导出（8.0.15）：时段与权限同经营总览，记审计
  app.get('/api/reports/executive/items.csv', { preHandler: guard('report.executive') }, async (req, reply) => {
    const { c, today } = await clockAndToday();
    const { from, to } = period(req.query, today);
    const { csv, rows } = await withReportScope(deps.sql, req, () => readSnapshot(deps.sql, (tx) => departmentItemsCsv(tx, from, to, c)));
    await writeAudit(deps.sql, { staffId: req.actor.id, action: 'export', targetType: 'executive_items', targetId: `${from}~${to}`, detail: { from, to, rows }, ip: req.ip });
    return csvReply(reply, `部门项目明细_${from}_${to}.csv`, csv);
  });

  app.get('/api/reports/members', { preHandler: guard('report.members') }, async (req) => {
    const { c, today } = await clockAndToday();
    const { from, to } = period(req.query, today);
    return withReportScope(deps.sql, req, () => readSnapshot(deps.sql, (tx) => membersReport(tx, from, to, c)));
  });

  // 客房（S7）：经营总览的岗位看
  app.get('/api/reports/rooms', { preHandler: guard('report.executive') }, async (req) => {
    const { today } = await clockAndToday();
    const { from, to } = period(req.query, today);
    return withReportScope(deps.sql, req, () => readSnapshot(deps.sql, (tx) => roomsReport(tx, from, to)));
  });

  app.get('/api/reports/technicians', { preHandler: guard('report.technicians') }, async (req) => {
    const { today } = await clockAndToday();
    const { from, to } = period(req.query, today);
    const report = await withReportScope(deps.sql, req, () => readSnapshot(deps.sql, (tx) => technicianReport(tx, from, to)));
    return can(req.actor, 'report.commission') ? report : withoutCommission(report);
  });

  // CRM 提成绩效只看当前门店，两条路径都在读数据前核对岗位，不沿用经营看板的跨店或导出权限。
  const performancePeriod = async (req: FastifyRequest) => {
    if (!canManageTechnicianPerformance(req.actor)) throw forbidden();
    const { c, today } = await clockAndToday();
    return { ...period(req.query, today), c };
  };
  app.get('/api/technician-admin/performance', { preHandler: guard() }, async (req) => {
    const { from, to, c } = await performancePeriod(req);
    return readSnapshot(deps.sql, (tx) => technicianPerformance(tx, from, to, c));
  });
  app.get('/api/technician-admin/performance.csv', { preHandler: guard() }, async (req, reply) => {
    const { from, to, c } = await performancePeriod(req);
    const { ids } = parse(z.object({ ids: z.string('请勾选要导出的技师').regex(/^[1-9]\d*(,[1-9]\d*)*$/, '请选择要导出的技师') }), req.query);
    const selected = new Set(ids.split(',').map(Number));
    const report = await readSnapshot(deps.sql, (tx) => technicianPerformance(tx, from, to, c));
    const rows = report.rows.filter((t) => selected.has(t.id));
    if (rows.length !== selected.size) throw badRequest('有人已不在本店名册，请刷新后重新勾选');
    await writeAudit(deps.sql, {
      staffId: req.actor.id,
      action: 'export',
      targetType: 'technician_performance',
      targetId: `${from}~${to}`,
      detail: { technicianIds: rows.map((t) => t.id) },
      ip: req.ip,
    });
    return csvReply(
      reply,
      `提成绩效_${from}_${to}.csv`,
      toCsv([
        [
          '开始营业日',
          '结束营业日',
          '工号',
          '技师',
          '花名',
          '类型',
          '等级',
          '上钟数量',
          '其中扩钟',
          '已下钟',
          '其中待结算',
          '净结账钟数',
          '项目金额（元）',
          '默认提成（元）',
          '项目单设提成（元）',
          '点钟奖励（元）',
          '提成合计（元）',
        ],
        ...rows.map((t) => [
          from,
          to,
          t.techNo,
          t.name,
          t.nickname,
          t.kind,
          PRICE_TIER_LABELS[t.grade],
          t.started,
          t.extensions,
          t.finished,
          t.pending,
          t.settled,
          csvYuan(t.amount),
          csvYuan(t.base),
          csvYuan(t.itemBase),
          csvYuan(t.bonus),
          csvYuan(t.total),
        ]),
      ]),
    );
  });

  // 提成明细（发工资核对用）：每条技师明细的结账单、手牌、项目、钟数、点钟 / 轮钟、金额与提成，按结账时刻的规则版本
  app.get('/api/reports/technicians/commission.csv', { preHandler: guard('report.commission') }, async (req, reply) => {
    const { today } = await clockAndToday();
    const { from, to } = period(req.query, today);
    const { lines, techs } = await withReportScope(deps.sql, req, () =>
      readSnapshot(deps.sql, async (tx) => ({
        lines: await withCommission(tx, await settledTechnicianLines(tx, from, to)),
        techs: await loadTechnicians(tx),
      })),
    );
    const yuan = csvYuan;
    await writeAudit(deps.sql, { staffId: req.actor.id, action: 'export', targetType: 'technician_commission', targetId: `${from}~${to}`, ip: req.ip });
    attachment(reply, `技师提成明细_${from}_${to}.csv`, CSV_TYPE);
    return toCsv([
      ['营业日', '结账单号', '计入', '手牌', '工号', '技师', '项目', '钟数', '上钟方式', '金额（元）', '基本提成（元）', '点钟奖励（元）', '提成合计（元）', '提成规则'],
      ...lines.map((l) => {
        const t = techs.get(l.technicianId)!;
        return [
          l.businessDate,
          l.checkoutNo,
          l.sign > 0 ? '结账' : '反结账冲回',
          l.tagCode,
          t.techNo,
          t.name,
          l.name,
          l.sign * l.quantity,
          l.callType === 'designated' ? '点钟' : '轮钟',
          yuan(l.sign * l.amount),
          yuan(l.base),
          yuan(l.bonus),
          yuan(l.base + l.bonus),
          l.versionId ? `第 ${l.versionId} 版` : '默认',
        ];
      }),
    ]);
  });

  app.get('/api/reports/duty', { preHandler: guard('ledger.readToday') }, async (req) => {
    const { c, today } = await clockAndToday();
    // 在店客人（姓名、手牌、入场时间、未结金额）属于「查看在店手牌」：没有这项权限的岗位（例如客户经理）看不到
    return withReportScope(deps.sql, req, () => readSnapshot(deps.sql, (tx) => dutyExtras(tx, today, c, { inStore: can(req.actor, 'frontdesk.read') })));
  });
}
