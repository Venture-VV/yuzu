// 班次结束自动下牌。整分扫描直接传入门店时刻，不靠真实等待或下一个前台请求。
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { businessDayStart } from '@shared/business-date';
import type { ClockroomBoard } from '@shared/clockroom';
import { SHIFT_END_KEY } from '@shared/stores';
import { runInStore } from '../src/server/lib/store-context';
import { upsertSetting } from '../src/server/lib/store-settings';
import { shiftDate } from '@shared/labels';
import { changeState, finishSession } from '../src/server/modules/clockroom';
import { statusMap } from '../src/server/modules/clockroom-status';
import { createStaff } from '../src/server/modules/staff';
import { sweepTechnicianShifts } from '../src/server/modules/technician-shift-end';
import { api, login, PASSWORD, setup, type TestContext } from './helpers';

let ctx: TestContext;
let lead: string;
let manager: string;
let itemId: number;
let seq = 0;
const rule = '/api/admin/technicians/shift-end-rule';
const setRule = (enabled: boolean, cookie = lead) => api(ctx.app, cookie, 'PUT', rule, { enabled });
const board = async () => (await api<ClockroomBoard>(ctx.app, ctx.clerk, 'GET', '/api/clockroom')).body;
const state = (id: number, action: string) => api(ctx.app, ctx.clerk, 'POST', `/api/clockroom/technicians/${id}/state`, { action, clientKey: randomUUID() });
const read = async (id: number) => (await ctx.sql`SELECT state, shift_result, duty_date FROM technician_status WHERE technician_id = ${id}`)[0];
const events = (id: number) => ctx.sql`SELECT detail, created_at FROM technician_events WHERE technician_id = ${id} AND kind = 'sign_out' AND detail->>'auto' = 'shift_end'`;

beforeAll(async () => {
  ctx = await setup();
  await createStaff(ctx.sql, { username: 'techlead', displayName: '保健部', role: 'duty_manager', position: 'wellness.lead', password: PASSWORD, mustChangePassword: false });
  await createStaff(ctx.sql, { username: 'techmgr', displayName: '店长', role: 'store_manager', password: PASSWORD, mustChangePassword: false });
  lead = await login(ctx.app, 'techlead');
  manager = await login(ctx.app, 'techmgr');
  await api(ctx.app, ctx.owner, 'PUT', '/api/admin/technicians/rules', { enabled: true });
  await api(ctx.app, ctx.owner, 'POST', '/api/frontdesk/tags/batch', { prefix: 'ZD', from: 1, to: 12, width: 2, zone: 'female' });
  const res = await api(ctx.app, ctx.owner, 'POST', '/api/items', { name: '班次测试项目', category: '足疗', price: 8800, technicianRequired: true });
  itemId = res.body.items.find((i: { name: string }) => i.name === '班次测试项目').id;
});
afterAll(async () => ctx.close());

async function signIn() {
  const no = `Z${++seq}`;
  const [t] = await ctx.sql<{ id: number }[]>`INSERT INTO technicians (tech_no,name,gender,grade) VALUES (${no},${no},'female','standard') RETURNING id`;
  expect((await state(t!.id, 'sign_in')).status).toBe(200);
  return t!.id;
}
async function schedule(id: number, date: string, start = 0, end = 1) {
  const [shift] = await ctx.sql`INSERT INTO technician_shifts (name,start_minute,end_minute) VALUES (${`班${id}-${start}`},${start},${end}) RETURNING id`;
  await ctx.sql`INSERT INTO technician_schedule (technician_id,work_date,shift_id) VALUES (${id},${date},${shift!.id})`;
}
const dispatch = (technicianId: number, visitId: number, callType = 'designated') =>
  api(ctx.app, ctx.clerk, 'POST', '/api/clockroom/dispatch', {
    clientKey: randomUUID(),
    visitId,
    itemId,
    quantity: 1,
    technicianId,
    callType,
    startNow: true,
    expectedTotal: 8800,
  });
async function working() {
  const id = await signIn();
  const guest = await api(ctx.app, ctx.clerk, 'POST', '/api/frontdesk/checkins', { clientKey: randomUUID(), guests: [{ tagCode: `ZD${String(seq).padStart(2, '0')}`, zone: 'female' }] });
  expect(guest.status).toBe(201);
  const visitId = guest.body.visits[0].id as number;
  expect((await dispatch(id, visitId)).status).toBe(200);
  const session = (await board()).sessions.find((s) => s.technicianId === id)!;
  return { id, visitId, session };
}

it('规则默认关，仅保健部高级管理员和店长能配置，关着时照旧手动下牌', async () => {
  expect((await api(ctx.app, manager, 'GET', rule)).body).toEqual({ enabled: false });
  for (const unauthorized of [ctx.clerk, ctx.owner]) expect((await setRule(true, unauthorized)).status).toBe(403);
  expect((await setRule(true, lead)).status).toBe(200);
  const rules = (await api(ctx.app, manager, 'GET', '/api/admin/rules')).body;
  expect(rules).toContainEqual(expect.objectContaining({ key: SHIFT_END_KEY, value: '开启', isDefault: false }));
  expect((await setRule(false, manager)).status).toBe(200);
  const id = await signIn();
  await schedule(id, (await board()).businessDate);
  await sweepTechnicianShifts(ctx);
  expect(await read(id)).toMatchObject({ state: 'on' });
  expect(await events(id)).toHaveLength(0);
  await state(id, 'sign_out');
});

it('到点无钟立即下牌，重复扫描只写一条日志，手动下牌与请假优先', async () => {
  await setRule(true);
  const date = (await board()).businessDate;
  const idle = await signIn();
  const techNo = `Z${seq}`;
  const manual = await signIn(),
    leave = await signIn();
  await state(manual, 'sign_out');
  await state(leave, 'leave');
  for (const id of [idle, manual, leave]) await schedule(id, date, 540, 1080);
  // 停用班次模板只影响今后的排班，已经排好的仍按原结束时间执行。
  await ctx.sql`UPDATE technician_shifts SET active = false WHERE id IN (SELECT shift_id FROM technician_schedule WHERE technician_id = ${idle})`;
  const at = businessDayStart(date, ctx.config.timezone, 18);
  await sweepTechnicianShifts(ctx, new Date(at.getTime() - 1));
  expect(await read(idle)).toMatchObject({ state: 'on' });
  await Promise.all([sweepTechnicianShifts(ctx, at), sweepTechnicianShifts(ctx, at)]);
  expect(await read(idle)).toMatchObject({ state: 'off', shiftResult: 'off' });
  expect(await events(idle)).toMatchObject([{ createdAt: at.toISOString(), detail: { reason: '班次结束·自动下牌', techNo, triggeredAt: at.toISOString() } }]);
  const logs = (await api(ctx.app, ctx.clerk, 'GET', '/api/clockroom/events')).body;
  expect(logs).toContainEqual(expect.objectContaining({ techNo, at: at.toISOString(), text: '班次结束·自动下牌' }));
  expect(await read(leave)).toMatchObject({ state: 'leave' });
  for (const id of [manual, leave]) expect(await events(id)).toHaveLength(0);
});

it('到点仍有点钟、加钟的继续服务，退出排位与派钟、叫号。下钟同一事务下牌', async () => {
  await setRule(true);
  const { id, visitId, session } = await working();
  const extension = await api(ctx.app, ctx.clerk, 'POST', `/api/clockroom/sessions/${session.id}/extend`, { clientKey: randomUUID(), quantity: 1, expectedTotal: 8800 });
  expect(extension.status).toBe(200);
  await schedule(id, (await board()).businessDate);
  await sweepTechnicianShifts(ctx);
  expect(await read(id)).toMatchObject({ state: 'on' });
  const d = await board();
  expect(d.technicians.find((t) => t.id === id)).toMatchObject({ busy: { status: 'serving' }, position: null, shiftEnded: true });
  expect(d.sessions.find((s) => s.id === session.id)).toMatchObject({ clocks: 2 });
  // 已开的钟仍可加时，另开一张订单会按新派钟拒绝。
  expect((await api(ctx.app, ctx.clerk, 'POST', `/api/clockroom/sessions/${session.id}/extend`, { clientKey: randomUUID(), quantity: 1, expectedTotal: 8800 })).status).toBe(200);
  expect(d.calls.some((c) => c.technicianId === id)).toBe(false);
  expect((await api(ctx.app, ctx.clerk, 'POST', '/api/clockroom/calls', { technicianId: id })).status).toBe(422);
  for (const mode of ['designated', 'rotation']) expect((await dispatch(id, visitId, mode)).body.error.code).toBe('TECHNICIAN_SHIFT_ENDED');
  expect((await api(ctx.app, ctx.clerk, 'POST', `/api/clockroom/sessions/${session.id}/finish`)).status).toBe(200);
  expect(await read(id)).toMatchObject({ state: 'off', shiftResult: 'off' });
  const [e] = await events(id);
  const [s] = await ctx.sql`SELECT ended_at FROM technician_sessions WHERE id=${session.id}`;
  expect(e!.createdAt).toBe(s!.endedAt);
  expect((await api(ctx.app, ctx.clerk, 'GET', '/api/tech-board')).body.techs.some((t: { id: number }) => t.id === id)).toBe(false);
  expect((await api(ctx.app, ctx.clerk, 'GET', '/api/frontdesk/technicians')).body.technicians.some((t: { id: number }) => t.id === id)).toBe(false);
  expect((await state(id, 'sign_in')).status).toBe(422);
});
it('前台结账收尾也在同一时刻下牌，不必另点下钟', async () => {
  await setRule(true);
  const { id, visitId } = await working();
  await schedule(id, (await board()).businessDate);
  const { totalAmount } = (await api(ctx.app, ctx.clerk, 'GET', `/api/frontdesk/checkout-preview?ids=${visitId}`)).body;
  const result = await api(ctx.app, ctx.clerk, 'POST', '/api/frontdesk/checkouts', {
    clientKey: randomUUID(),
    visitIds: [visitId],
    expectedTotal: totalAmount,
    payments: [{ method: 'cash', amount: totalAmount }],
  });
  expect(result.status).toBe(200);
  expect(await read(id)).toMatchObject({ state: 'off' });
  expect(await events(id)).toMatchObject([{ createdAt: result.body.createdAt }]);
});
it('还剩已派的等钟时不提前下牌，最后一张收尾只记一次', async () => {
  await setRule(true);
  const { id, visitId, session } = await working();
  expect((await dispatch(id, visitId)).status).toBe(200);
  const waiting = (await board()).sessions.find((s) => s.technicianId === id && s.status === 'waiting')!;
  await schedule(id, (await board()).businessDate);
  await api(ctx.app, ctx.clerk, 'POST', `/api/clockroom/sessions/${session.id}/finish`);
  expect(await read(id)).toMatchObject({ state: 'on' });
  expect(await events(id)).toHaveLength(0);
  for (const action of ['start', 'finish']) {
    expect((await api(ctx.app, ctx.clerk, 'POST', `/api/clockroom/sessions/${waiting.id}/${action}`)).status).toBe(200);
  }
  expect(await read(id)).toMatchObject({ state: 'off' });
  expect(await events(id)).toHaveLength(1);
});

it('跨零点的晚班按次日实际结束时刻下牌，切换营业日不影响', async () => {
  await setRule(true);
  const id = await signIn();
  const date = (await board()).businessDate;
  await schedule(id, date, 1080, 480);
  const at = businessDayStart(shiftDate(date, 1), ctx.config.timezone, 8);
  await sweepTechnicianShifts(ctx, new Date(at.getTime() - 1));
  expect(await read(id)).toMatchObject({ state: 'on' });
  await sweepTechnicianShifts(ctx, at);
  expect(await read(id)).toMatchObject({ state: 'off', shiftResult: 'off' });
  expect(await events(id)).toMatchObject([{ createdAt: at.toISOString() }]);
});

it('跨零点下钟已进入下一班，转为当班并保留到手动下牌', async () => {
  await setRule(true);
  const { id, session } = await working();
  const date = shiftDate((await board()).businessDate, 1);
  const next = shiftDate(date, 1);
  await ctx.sql`UPDATE technician_status SET business_date=${date}, duty_date=${date} WHERE technician_id=${id}`;
  await schedule(id, date, 1080, 0);
  await schedule(id, next, 0, 480);
  const at = businessDayStart(next, ctx.config.timezone, 1);
  await sweepTechnicianShifts(ctx, at);
  expect((await statusMap(ctx.sql, date, ctx.config.timezone, at)).get(id)).toMatchObject({ state: 'on', ended: true, nextDuty: next, dutyShift: { startMinute: 1080, endMinute: 0 } });
  expect(await events(id)).toHaveLength(0);
  const actor = { id: ctx.clerkId, username: 'clerk', displayName: '测试店员', role: 'clerk' as const, duties: [], mustChangePassword: false };
  await finishSession(ctx, session.id, { actor, at });
  expect(await read(id)).toMatchObject({ state: 'on', dutyDate: next, shiftResult: 'retained' });
  expect((await statusMap(ctx.sql, date, ctx.config.timezone, at)).get(id)).toMatchObject({ state: 'on', shiftResult: 'retained', dutyShift: { startMinute: 0, endMinute: 480 } });
  const afterShift = businessDayStart(next, ctx.config.timezone, 10);
  await sweepTechnicianShifts(ctx, afterShift);
  expect((await statusMap(ctx.sql, next, ctx.config.timezone, afterShift)).get(id)).toMatchObject({ state: 'on', shiftResult: 'retained' });
  await changeState(ctx, id, { action: 'sign_out' }, { actor, at: afterShift });
  expect(await read(id)).toMatchObject({ state: 'off' });
  expect(await events(id)).toHaveLength(0);
});

it('第二家店的独立开关只影响本店，休息中的技师到点也会下牌', async () => {
  await setRule(false);
  const date = (await board()).businessDate;
  const local = await signIn();
  await schedule(local, date, 540, 1080);
  const [store] = await ctx.sql`INSERT INTO stores (code, name, entity_id) VALUES ('SHB', '班次二店', 1) RETURNING id`;
  const branch = await runInStore(Number(store!.id), () =>
    ctx.sql.begin(async (tx) => {
      await upsertSetting(tx, SHIFT_END_KEY, { enabled: true }, ctx.ownerId);
      const [branchTech] = await tx`INSERT INTO technicians (tech_no,name,gender,grade) VALUES ('SB1','二店技师','female','standard') RETURNING id`;
      const id = Number(branchTech!.id);
      const [shift] = await tx`INSERT INTO technician_shifts (name,start_minute,end_minute) VALUES ('二店早班',540,1080) RETURNING id`;
      await tx`INSERT INTO technician_schedule (technician_id,work_date,shift_id) VALUES (${id},${date},${shift!.id})`;
      await tx`INSERT INTO technician_status (technician_id,business_date,state,queue_key) VALUES (${id},${date},'rest',now())`;
      return id;
    }),
  );
  await sweepTechnicianShifts(ctx, businessDayStart(date, ctx.config.timezone, 18));
  expect(await read(local)).toMatchObject({ state: 'on' });
  expect(await events(local)).toHaveLength(0);
  expect(await read(branch)).toMatchObject({ state: 'off' });
  expect(await events(branch)).toHaveLength(1);
});
