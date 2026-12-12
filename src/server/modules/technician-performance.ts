import { businessDayStart } from '@shared/business-date';
import { shiftDate } from '@shared/labels';
import type { PerformanceRow, TechnicianPerformance } from '@shared/technician-performance';
import type { Db } from '../db';
import { currentStoreId } from '../lib/store-context';
import { commissionBreakdown, settledTechnicianLines } from './commission';
import type { Clock } from './reports';
import { loadTechnicians } from './technicians';

/** 工作量按实际上下钟时刻统计。扩钟是同一钟单首笔之后追加的数量，首笔一次派多个钟不算扩钟。
 * 收入与提成按结账营业日计算，反结账冲回；两组数据从同一只读快照取得。 */
export async function technicianPerformance(db: Db, from: string, to: string, clock: Clock): Promise<TechnicianPerformance> {
  const rows = new Map<number, PerformanceRow>();
  for (const t of (await loadTechnicians(db)).values()) {
    if (!t.active) continue;
    const { id, techNo, name, nickname, kind, grade } = t;
    rows.set(id, { id, techNo, name, nickname, kind, grade, started: 0, extensions: 0, finished: 0, pending: 0, settled: 0, amount: 0, base: 0, itemBase: 0, bonus: 0, total: 0 });
  }
  const start = businessDayStart(from, clock.tz, clock.startHour);
  const end = businessDayStart(shiftDate(to, 1), clock.tz, clock.startHour);
  const work = await db<Pick<PerformanceRow, 'id' | 'started' | 'extensions' | 'finished' | 'pending'>[]>`
    WITH activity AS (
      SELECT s.technician_id AS id, l.quantity, b.status = 'open' AS unpaid,
             s.started_at >= ${start} AND s.started_at < ${end} AS started,
             s.ended_at >= ${start} AND s.ended_at < ${end} AS finished,
             EXISTS (SELECT 1 FROM bill_lines first_line WHERE first_line.session_id = s.id AND first_line.id < l.id) AS extension
      FROM technician_sessions s JOIN bill_lines l ON l.session_id = s.id AND l.status = 'active'
      JOIN bills b ON b.id = l.bill_id AND b.store_id = ${currentStoreId()}
      WHERE s.store_id = ${currentStoreId()} AND s.status IN ('serving', 'done')
        AND ((s.started_at >= ${start} AND s.started_at < ${end}) OR (s.ended_at >= ${start} AND s.ended_at < ${end}))
    )
    SELECT id, coalesce(sum(quantity) FILTER (WHERE started), 0) AS started,
           coalesce(sum(quantity) FILTER (WHERE started AND extension), 0) AS extensions,
           coalesce(sum(quantity) FILTER (WHERE finished), 0) AS finished,
           coalesce(sum(quantity) FILTER (WHERE finished AND unpaid), 0) AS pending
    FROM activity GROUP BY id`;
  for (const item of work) {
    const row = rows.get(item.id);
    if (row) Object.assign(row, item);
  }

  const { lines, current: rules } = await commissionBreakdown(db, await settledTechnicianLines(db, from, to));
  for (const line of lines) {
    const row = rows.get(line.technicianId);
    if (!row) continue;
    row.settled += line.sign * line.quantity;
    row.amount += line.sign * line.amount;
    if (line.itemOverride) row.itemBase += line.base;
    else row.base += line.base;
    row.bonus += line.bonus;
    row.total += line.base + line.bonus;
  }
  const ids = Object.keys(rules.items).map(Number);
  const items = ids.length ? await db<{ id: number; name: string }[]>`SELECT id, name FROM service_items WHERE id IN ${db(ids)}` : [];
  return { from, to, rows: [...rows.values()], rules, itemNames: Object.fromEntries(items.map((item) => [item.id, item.name])) };
}
