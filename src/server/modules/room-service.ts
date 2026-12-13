import { PassThrough } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { isTechnicianBusinessType } from '@shared/spaces';
import type { RoomServiceCall } from '@shared/room-service';
import { guard, guardAny } from '../auth/guard';
import type { Deps } from '../lib/context';
import { conflict, notFound } from '../lib/errors';
import { currentStoreId } from '../lib/store-context';
import { setTxTimeouts } from '../lib/tx';
import { idParam, parse } from '../lib/validate';

const CallInput = z.strictObject({ clientKey: z.uuid() });
const receive = ['room.operate', 'technician.dispatch', 'dining.orderWater', 'dining.orderFruit'] as const;
const channel = 'yuzu_technician_change';

export function registerRoomServiceRoutes(app: FastifyInstance, { sql }: Deps) {
  app.get(
    '/api/room-center/calls',
    { preHandler: guardAny(...receive) },
    async () =>
      sql<RoomServiceCall[]>`SELECT id, room_code, called_at FROM room_service_calls
      WHERE store_id = ${currentStoreId()} AND closed_at IS NULL ORDER BY id`,
  );

  app.post('/api/room-center/rooms/:id/call', { preHandler: guard('technician.dispatch') }, async (req) => {
    const { id } = parse(idParam, req.params);
    const { clientKey } = parse(CallInput, req.body);
    const store = currentStoreId();
    return sql.begin(async (tx) => {
      await setTxTimeouts(tx);
      const [space] = await tx<{ code: string; businessType: string }[]>`
        SELECT code, business_type FROM spaces WHERE store_id = ${store} AND id = ${id} AND active FOR SHARE`;
      if (!space || !isTechnicianBusinessType(space.businessType)) throw notFound('请选择本店在用的技师服务房间');
      const [created] = await tx<{ id: number }[]>`
        INSERT INTO room_service_calls (store_id, space_id, room_code, client_key, called_by)
        VALUES (${store}, ${id}, ${space.code}, ${clientKey}, ${req.actor.id})
        ON CONFLICT (store_id, client_key) DO NOTHING RETURNING id`;
      if (created) return created;
      // 包括接收端已经人工关闭的情况。重发同一个编号不得重新响铃。
      const [previous] = await tx<{ id: number }[]>`
        SELECT id FROM room_service_calls WHERE store_id = ${store} AND client_key = ${clientKey}
          AND space_id = ${id} AND called_by = ${req.actor.id}`;
      if (!previous) throw conflict('CALL_KEY_REUSED', '呼叫编号已用于其他请求');
      return previous;
    });
  });

  app.post('/api/room-center/calls/:id/close', { preHandler: guardAny(...receive) }, async (req) => {
    const { id } = parse(idParam, req.params);
    const store = currentStoreId();
    const changed = await sql`UPDATE room_service_calls SET closed_at = now(), closed_by = ${req.actor.id}
      WHERE store_id = ${store} AND id = ${id} AND closed_at IS NULL RETURNING id`;
    if (!changed.length && !(await sql`SELECT 1 FROM room_service_calls WHERE store_id = ${store} AND id = ${id}`).length) throw notFound('没有这条呼叫');
    return { id };
  });

  // 一个进程共用一个 PostgreSQL 监听连接。流只发送本店刷新信号，数据仍由各业务接口按当前权限返回。
  const streams = new Map<PassThrough, number>();
  let subscription: ReturnType<typeof sql.listen> | undefined;
  const send = (stream: PassThrough, kind: string) => {
    if (!stream.write(`data: ${kind}\n\n`)) stream.destroy();
  };
  const listen = () =>
    sql.listen(
      channel,
      (message) => {
        const [store, kind] = message.split(':');
        if (kind !== 'calls' && kind !== 'clock' && kind !== 'roster') return;
        for (const [stream, id] of streams) if (Number(store) === id) send(stream, kind);
      },
      () => {
        for (const stream of streams.keys()) send(stream, 'ready');
      },
    );
  app.get(
    '/api/technician-updates',
    {
      preHandler: guardAny(...receive, 'technician.manage', 'technician.board', 'technician.announce'),
      exposeHeadRoute: false,
    },
    async (req, reply) => {
      try {
        await (subscription ??= listen());
      } catch (error) {
        subscription = undefined;
        throw error;
      }
      const stream = new PassThrough();
      streams.set(stream, currentStoreId());
      // 连接定期重新校验登录和门店。接收方重连即读未关闭的呼叫，不依赖推送历史。
      let ticks = 0;
      const timer = setInterval(() => {
        if (++ticks >= 20) stream.end();
        else if (!stream.write(': heartbeat\n\n')) stream.destroy();
      }, 15000);
      const dispose = () => {
        streams.delete(stream);
        clearInterval(timer);
        stream.destroy();
      };
      reply.raw.once('close', dispose);
      stream.once('close', dispose);
      if (req.raw.destroyed && reply.raw.destroyed) return dispose();
      stream.write('retry: 250\n\ndata: ready\n\n');
      return reply.header('Cache-Control', 'no-cache, no-transform').header('X-Accel-Buffering', 'no').type('text/event-stream').send(stream);
    },
  );
  app.addHook('preClose', async () => {
    for (const stream of streams.keys()) stream.end();
    if (subscription) await (await subscription).unlisten();
  });
}
