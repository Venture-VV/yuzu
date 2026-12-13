// 只用独立测试库的合成技师、客人和预约。验证 CRM 与前台、钟房共用的单据与时段。
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { technicianBookingStatus, type BookingBoard, type BookingSlot } from '../src/shared/bookings';
import { shiftDate } from '../src/shared/labels';
import { sweepBookings } from '../src/server/modules/bookings';
import { api, setup, type TestContext } from './helpers';

let ctx: TestContext;
let techId: number;
let itemId: number;
let date: string;
let slots: BookingSlot[];

const board = async (d = date): Promise<BookingBoard> => (await api(ctx.app, ctx.clerk, 'GET', `/api/bookings?date=${d}`)).body;
const read = async (id: number) => (await api(ctx.app, ctx.clerk, 'GET', `/api/bookings/${id}`)).body;
const create = async (slot: number, extra: Record<string, unknown> = {}) =>
  api(ctx.app, ctx.clerk, 'POST', '/api/bookings', {
    clientKey: randomUUID(),
    kind: 'technician',
    guestName: '合成预约客人',
    guestPhone: '13900000123',
    technicianId: techId,
    startsAt: slots[slot]!.startsAt,
    technicianBooking: { type: 'outside' },
    ...extra,
  });
const change = async (id: number, action: string, expectedVersion = 1, extra: Record<string, unknown> = {}) =>
  api(ctx.app, ctx.clerk, 'POST', `/api/bookings/${id}/change`, {
    clientKey: randomUUID(),
    action,
    expectedVersion,
    ...extra,
  });

beforeAll(async () => {
  ctx = await setup({ keepDefaultSwitches: true });
  const today = (await api(ctx.app, ctx.clerk, 'GET', '/api/auth/me')).body.today;
  date = shiftDate(today, 1);
  const item = await api(ctx.app, ctx.owner, 'POST', '/api/items', { name: '合成技术服务', durationMinutes: 60, technicianRequired: true, prices: { standard: 12800, professional: 15800 } });
  expect(item.status).toBe(200);
  itemId = item.body.items.find((i: { name: string }) => i.name === '合成技术服务').id;
  const t = await api(ctx.app, ctx.owner, 'POST', '/api/admin/technicians', { techNo: 'T08', name: '预约合成', gender: 'female', grade: 'professional' });
  expect(t.status).toBe(200);
  techId = t.body.technicians.find((x: { techNo: string }) => x.techNo === 'T08').id;
  slots = (await api(ctx.app, ctx.clerk, 'GET', `/api/bookings/slots?kind=technician&date=${date}&technicianId=${techId}`)).body;
  expect(slots.length).toBeGreaterThan(12);
});
afterAll(async () => ctx?.close());

describe('技师管理的预约', () => {
  it('只填四项即可，缺任何一项、项目档位不符或类型不对时拒绝', async () => {
    for (const fields of [{ guestName: ' ' }, { guestPhone: '' }, { guestPhone: '1234' }, { technicianId: null }, { startsAt: undefined }, { technicianBooking: { type: 'bad' } }]) {
      expect((await create(0, fields)).status).toBe(400);
    }
    expect((await create(0, { itemId, technicianBooking: { type: 'in_store', tier: 'standard' } })).body.error.code).toBe('BOOKING_TIER');
    const r = await create(0);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ status: 'pending', technicianId: techId, itemId: null, technicianBooking: { type: 'outside', followUp: 'confirmation' } });
    expect(Date.parse(r.body.endsAt) - Date.parse(r.body.startsAt)).toBe(60 * 60_000);
    expect((await create(1, { itemId, technicianBooking: undefined })).body.error.code).toBe('BOOKING_TAKEN');
    expect((await change(r.body.id, 'reschedule', 1, { startsAt: slots[2]!.startsAt, technicianId: null })).status).toBe(400);
    expect((await change(r.body.id, 'reschedule', 1, { startsAt: slots[2]!.startsAt })).status).toBe(200);
    const cancelled = await change(r.body.id, 'cancel', 2, { reason: '合成取消' });
    expect(technicianBookingStatus(cancelled.body)).toBe('cancelled');
  });

  it('前台约项目和技师管理只约人并发抢同一时段，只能锁定一张单', async () => {
    const results = await Promise.all([create(3), create(3, { itemId, technicianBooking: undefined })]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(results.find((r) => r.status === 409)?.body.error.code).toBe('BOOKING_TAKEN');
    const booked = (await board()).bookings.filter((b) => b.startsAt === slots[3]!.startsAt);
    expect(booked).toHaveLength(1);
    expect((await change(booked[0]!.id, 'cancel', 1, { reason: '并发测试结束' })).status).toBe(200);
  });

  it('按营业日查单、完整保存登记信息，跟进每一步核对版本且重提不会多走一步，派钟下钟后才完成', async () => {
    const technicianBooking = { type: 'invitation', tagCode: 'T010', referrer: '合成邀约人', followUp: 'payment', tier: 'professional' };
    const fields = { clientKey: randomUUID(), itemId, technicianBooking, note: '先电话确认' };
    const created = await create(6, fields);
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    const { id } = created.body;
    expect((await create(6, fields)).body.id).toBe(id);
    expect((await board()).bookings.find((b) => b.id === id)).toMatchObject({ technicianBooking, note: fields.note, itemName: '合成技术服务' });
    expect((await board(shiftDate(date, -1))).bookings.some((b) => b.id === id)).toBe(false);
    expect(technicianBookingStatus(created.body)).toBe('payment');
    expect((await change(id, 'confirm')).body.error.code).toBe('BOOKING_FOLLOW_UP');
    const clientKey = randomUUID();
    for (let i = 0; i < 2; i++) expect(technicianBookingStatus((await change(id, 'follow_up', 1, { clientKey })).body)).toBe('acceptance');
    expect((await change(id, 'follow_up', 1)).body.error.code).toBe('BOOKING_CHANGED');
    expect(technicianBookingStatus((await change(id, 'follow_up', 2)).body)).toBe('confirmation');
    expect((await change(id, 'arrive', 3, { tagCode: 'T010' })).body.error.code).toBe('BOOKING_FOLLOW_UP');
    expect(technicianBookingStatus((await change(id, 'confirm', 3)).body)).toBe('ready');
    await api(ctx.app, ctx.owner, 'POST', '/api/frontdesk/tags/batch', { prefix: 'T', from: 10, to: 10, width: 3, zone: 'female' });
    const inStore = await api(ctx.app, ctx.clerk, 'POST', '/api/frontdesk/checkins', { clientKey: randomUUID(), guests: [{ tagCode: 'T010', zone: 'female' }] });
    expect(inStore.status, JSON.stringify(inStore.body)).toBe(201);
    const visitId = inStore.body.visits[0].id;
    expect((await change(id, 'arrive', 4, { tagCode: 'T010' })).body.status).toBe('arrived');
    await api(ctx.app, ctx.clerk, 'POST', '/api/clockroom/sign-in-all');
    const dispatched = await api(ctx.app, ctx.clerk, 'POST', '/api/clockroom/dispatch', {
      clientKey: randomUUID(),
      visitId,
      technicianId: techId,
      itemId,
      bookingId: id,
      quantity: 1,
      startNow: true,
      callType: 'designated',
      expectedTotal: 15800,
    });
    expect(dispatched.status, JSON.stringify(dispatched.body)).toBe(200);
    expect(technicianBookingStatus(await read(id))).toBe('ready');
    const [session] = await ctx.sql<{ id: number }[]>`SELECT id FROM technician_sessions WHERE booking_id = ${id}`;
    expect((await api(ctx.app, ctx.clerk, 'POST', `/api/clockroom/sessions/${session!.id}/finish`)).status).toBe(200);
    expect(technicianBookingStatus(await read(id))).toBe('completed');
  });

  it('超时沿用预约规则，释放时段并在技师查询里显示已超时', async () => {
    const created = await create(12);
    expect(created.status).toBe(200);
    await sweepBookings(ctx.sql, new Date(Date.parse(created.body.startsAt) + 31 * 60_000));
    expect(technicianBookingStatus(await read(created.body.id))).toBe('expired');
    expect((await create(12)).status).toBe(200);
  });
});
