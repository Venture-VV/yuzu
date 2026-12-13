import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createStaff } from '../src/server/modules/staff';
import { shiftDate } from '../src/shared/labels';
import type { TechnicianPerformance } from '../src/shared/technician-performance';
import type { TechnicianAdmin } from '../src/shared/technicians';
import { api, login, PASSWORD, setup, type TestContext } from './helpers';

let ctx: TestContext;
let manager: string;
let lead: string;
let today: string;
const endpoint = '/api/technician-admin/performance';
const current = () => `from=${today}&to=${today}`;
const report = async (cookie = manager, params = current()) => {
  const result = await api<TechnicianPerformance>(ctx.app, cookie, 'GET', `${endpoint}?${params}`);
  expect(result.status, JSON.stringify(result.body)).toBe(200);
  return result.body;
};
const csv = (cookie: string, ids: number[]) => api<string>(ctx.app, cookie, 'GET', `${endpoint}.csv?${current()}&ids=${ids.join(',')}`);
const tech = { name: '张小明', nickname: '小雅', kind: '足浴', grade: 'professional', gender: 'female', skills: ['足疗'] };
const ids: number[] = [];

beforeAll(async () => {
  ctx = await setup();
  await createStaff(ctx.sql, { username: 'boss', displayName: '店总', role: 'store_manager', password: PASSWORD, mustChangePassword: false });
  await createStaff(ctx.sql, { username: 'lead', displayName: '保健部主管', role: 'duty_manager', position: 'wellness.lead', password: PASSWORD, mustChangePassword: false });
  manager = await login(ctx.app, 'boss');
  lead = await login(ctx.app, 'lead');
  today = (await api(ctx.app, manager, 'GET', '/api/auth/me')).body.today;
  expect((await api(ctx.app, ctx.owner, 'PUT', '/api/admin/technicians/rules', { enabled: true })).status).toBe(200);
  for (const [techNo, name] of [
    ['01', tech.name],
    ['02', '李芳'],
    ['03', '王强'],
  ] as const) {
    const res = await api<TechnicianAdmin>(ctx.app, manager, 'POST', '/api/admin/technicians', { ...tech, techNo, name });
    expect(res.status).toBe(200);
    ids.push(res.body.technicians.find((t) => t.techNo === techNo)!.id);
  }
});
afterAll(async () => ctx.close());

it('技师名册同步到绩效，只有保健部负责人和店长可查看与导出，日期区间沿用报表校验', async () => {
  for (const cookie of [ctx.clerk, ctx.owner]) {
    expect((await api(ctx.app, cookie, 'GET', `${endpoint}?${current()}`)).status).toBe(403);
    expect((await csv(cookie, ids)).status).toBe(403);
  }
  const data = await report(lead);
  expect(data.rows.map((t) => t.id)).toEqual(ids);
  expect(data.rows[0]).toMatchObject({ name: tech.name, nickname: tech.nickname, kind: tech.kind, grade: tech.grade, total: 0 });
  expect((await api(ctx.app, manager, 'GET', `${endpoint}?from=2026-02-30&to=${today}`)).status).toBe(400);
  expect((await api(ctx.app, manager, 'GET', `${endpoint}?from=${today}&to=${shiftDate(today, -1)}`)).status).toBe(400);
  expect((await csv(manager, [])).status).toBe(400);
  expect((await csv(manager, [ids[0]!, 999999])).status).toBe(400);
  const single = await csv(lead, [ids[0]!]);
  expect(single.status).toBe(200);
  expect(single.body).toContain('张小明');
  expect(single.body).not.toContain('李芳');
  const both = await csv(manager, [ids[0]!, ids[1]!]);
  expect(both.body).toContain('张小明');
  expect(both.body).toContain('李芳');
  expect(both.body).not.toContain('王强');
});

it('下钟后可见扩钟与待结算，计提只看结账，改规则后原单冲回仍按原版本', async () => {
  const post = (path: string, body?: unknown) => api(ctx.app, ctx.clerk, 'POST', path, body);
  const item = await api(ctx.app, ctx.owner, 'POST', '/api/items', { name: '足疗', category: '足疗', prices: { standard: 19800, professional: 23800 }, technicianRequired: true });
  const itemId = item.body.items.find((i: { name: string }) => i.name === '足疗').id;
  const rules = { base: { kind: 'percent', rateBp: 4500 }, designatedBonus: 1500, items: { [itemId]: { kind: 'fixed', perClock: { standard: 6000, professional: 7000 } } } };
  const update = (items: object) => api(ctx.app, ctx.owner, 'PUT', '/api/admin/technicians/commission', { rules: { ...rules, items } });
  expect((await update(rules.items)).status).toBe(200);
  expect((await api(ctx.app, ctx.owner, 'POST', '/api/frontdesk/tags/batch', { prefix: 'C', from: 1, to: 2, width: 3, zone: 'female' })).status).toBe(200);
  const visit = await post('/api/frontdesk/checkins', { clientKey: randomUUID(), guests: [{ tagCode: 'C001', zone: 'female' }] });
  const visitId = visit.body.visits[0].id;
  expect((await post(`/api/clockroom/technicians/${ids[0]}/state`, { action: 'sign_in' })).status).toBe(200);
  expect(
    (await post('/api/clockroom/dispatch', { clientKey: randomUUID(), visitId, itemId, technicianId: ids[0], quantity: 1, startNow: true, callType: 'rotation', expectedTotal: 23800 })).status,
  ).toBe(200);
  const sessionId = (await api(ctx.app, ctx.clerk, 'GET', '/api/clockroom')).body.sessions[0].id;
  expect((await post(`/api/clockroom/sessions/${sessionId}/extend`, { clientKey: randomUUID(), quantity: 2, expectedTotal: 47600 })).status).toBe(200);
  expect((await report()).rows[0]).toMatchObject({ started: 3, extensions: 2, finished: 0, pending: 0, total: 0 });
  expect((await post(`/api/clockroom/sessions/${sessionId}/finish`)).status).toBe(200);
  expect((await report()).rows[0]).toMatchObject({ finished: 3, pending: 3, settled: 0, total: 0 });
  const { totalAmount } = (await api(ctx.app, ctx.clerk, 'GET', `/api/frontdesk/checkout-preview?ids=${visitId}`)).body;
  const settle = () => post('/api/frontdesk/checkouts', { clientKey: randomUUID(), visitIds: [visitId], expectedTotal: totalAmount, payments: [{ method: 'cash', amount: totalAmount }] });
  const checkout = await settle();
  expect(checkout.status, JSON.stringify(checkout.body)).toBe(200);
  const paid = await report();
  expect(paid.rules).toEqual(rules);
  expect(paid.itemNames[itemId]).toBe('足疗');
  expect(paid.rows[0]).toMatchObject({ pending: 0, settled: 3, base: 0, itemBase: 21000, bonus: 3000, total: 24000 });
  const yesterday = shiftDate(today, -1);
  expect((await report(manager, `from=${yesterday}&to=${yesterday}`)).rows[0]).toMatchObject({ started: 0, finished: 0, total: 0 });
  expect((await update({})).status).toBe(200);
  expect((await report()).rows[0]).toMatchObject({ itemBase: 21000, total: 24000 });
  expect((await csv(lead, [ids[0]!])).body).toContain('714.00,0.00,210.00,30.00,240.00');
  expect((await api(ctx.app, ctx.owner, 'POST', `/api/frontdesk/checkouts/${checkout.body.id}/void`, { reason: '测试冲回' })).status).toBe(200);
  expect((await report()).rows[0]).toMatchObject({ pending: 3, settled: 0, base: 0, itemBase: 0, bonus: 0, total: 0 });
  expect((await settle()).status).toBe(200);
  expect((await report()).rows[0]).toMatchObject({ pending: 0, settled: 3, base: 32130, itemBase: 0, bonus: 3000, total: 35130 });
});

it('离职从在职绩效移除，原工号复职可调岗位，旧档案重复提交不能覆盖新岗位', async () => {
  const id = ids[2]!;
  const save = (body: object) => api<TechnicianAdmin>(ctx.app, manager, 'PUT', `/api/admin/technicians/${id}`, { ...tech, name: '王强', ...body });
  const left = (await save({ active: false })).body.technicians.find((t) => t.id === id)!;
  expect(left).toMatchObject({ active: false, leftOn: today, nickname: tech.nickname, kind: tech.kind, grade: tech.grade, skills: tech.skills });
  expect((await report()).rows).toHaveLength(2);
  expect((await csv(manager, [id])).status).toBe(400);
  const unchanged = await save({ active: true, expectedLeftOn: left.leftOn });
  expect(unchanged.body.technicians.find((t) => t.id === id)).toMatchObject({ active: true, leftOn: null, techNo: '03', kind: tech.kind, grade: tech.grade, skills: tech.skills });
  expect((await save({ active: false })).status).toBe(200);
  const restored = await save({ active: true, expectedLeftOn: left.leftOn, kind: '按摩', grade: 'premium' });
  expect(restored.status).toBe(200);
  expect(restored.body.technicians.find((t) => t.id === id)).toMatchObject({ active: true, techNo: '03', leftOn: null, kind: '按摩', grade: 'premium', skills: tech.skills });
  expect((await save({ active: true, expectedLeftOn: left.leftOn })).status).toBe(409);
  expect((await report()).rows[2]).toMatchObject({ id, kind: '按摩', grade: 'premium' });
});

it('其他部门负责人不能查看，另一门店同工号的技师不出现在本店名册、勾选导出或复职操作里', async () => {
  await createStaff(ctx.sql, { username: 'elsewhere', displayName: '前厅负责人', role: 'duty_manager', position: 'front.lead', password: PASSWORD, mustChangePassword: false });
  const otherLead = await login(ctx.app, 'elsewhere');
  expect((await api(ctx.app, otherLead, 'GET', `${endpoint}?${current()}`)).status).toBe(403);
  expect((await csv(otherLead, [ids[0]!])).status).toBe(403);

  const entity = await api(ctx.app, ctx.owner, 'POST', '/api/admin/entities', { name: '分店主体' });
  const store = await api(ctx.app, ctx.owner, 'POST', '/api/admin/stores', { name: '分店', code: 'FT', entityId: entity.body.id });
  expect((await api(ctx.app, ctx.owner, 'POST', '/api/auth/store', { storeId: store.body.id })).status).toBe(200);
  const second = await api<TechnicianAdmin>(ctx.app, ctx.owner, 'POST', '/api/admin/technicians', { ...tech, techNo: '01', name: '分店一号' });
  const secondId = second.body.technicians[0]!.id;
  expect((await report(lead, `${current()}&scope=all`)).rows.map((t) => t.id)).toEqual(ids);
  expect((await csv(lead, [secondId])).status).toBe(400);
  expect((await api(ctx.app, manager, 'PUT', `/api/admin/technicians/${secondId}`, { ...tech, active: true, expectedLeftOn: null })).status).toBe(404);
});
