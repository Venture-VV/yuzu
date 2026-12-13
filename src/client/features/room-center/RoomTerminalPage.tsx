import { useState } from 'react';
import { Link, Navigate, useParams } from 'react-router';
import { ArrowLeft, Timer } from 'lucide-react';
import type { RoomCard } from '@shared/room-center';
import { LoadFailed } from '../../components/LoadFailed';
import { Card, Notice, Skeleton } from '../../components/ui';
import { useCan, useSession } from '../../lib/session';
import { formatTime } from '../../lib/utils';
import { useServerNow } from '../../lib/serverClock';
import { useTechnicianUpdates } from '../technicians/useTechnicianUpdates';
import { useRefreshRoomCenter, useRoomCenter } from './queries';
import { CallService } from './ServiceCalls';
import { ExtendRoomDialog } from './RoomActions';
import { SessionRow, useRoomClock } from './RoomDialog';

export function RoomTerminalPage() {
  const can = useCan();
  const session = useSession();
  if (!can('technician.dispatch') || !session.technicians) return <Navigate to="/crm" replace />;
  return <Terminal />;
}

function Terminal() {
  const { spaceId } = useParams();
  const view = useRoomCenter();
  useTechnicianUpdates();
  const now = useServerNow(view.data?.serverTime, 1000);
  const room = view.data?.rooms.find((r) => r.kind === 'service' && r.spaceId === Number(spaceId));
  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto max-w-4xl space-y-6 p-5 md:p-8">
        <Link to="/crm/room-center" className="inline-flex items-center gap-2 text-sm font-semibold text-ink-2 hover:text-pine">
          <ArrowLeft className="size-4" />
          房态中心
        </Link>
        {view.isPending ? (
          <Skeleton className="h-56" />
        ) : view.isError ? (
          <LoadFailed title="房间信息没取回来" onRetry={() => void view.refetch()} retrying={view.isFetching} />
        ) : room ? (
          <RoomServices key={room.spaceId} room={room} now={now} />
        ) : (
          <Notice tone="warning" title="未找到本店的技师服务房间，请返回房态中心重新选择。" />
        )}
      </div>
    </div>
  );
}

function RoomServices({ room, now }: { room: RoomCard; now: number }) {
  const can = useCan();
  const { clock, clockBusy, clockError } = useRoomClock(room);
  const [extend, setExtend] = useState<number | null>(null);
  const refresh = useRefreshRoomCenter();
  const current = room.guests.flatMap((g) => g.sessions).find((s) => s.id === extend && s.status === 'serving');
  return (
    <section className="space-y-5" data-testid="room-terminal">
      <header className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <p className="mb-1 text-sm font-semibold text-ink-3">
            {room.floor} · {room.businessType}
          </p>
          <h1 className="text-3xl font-bold text-ink">
            {room.code} 房 <span className="ml-1 text-lg font-medium text-ink-2">{room.name}</span>
          </h1>
        </div>
        <CallService spaceId={room.spaceId!} code={room.code} />
      </header>
      {clockError && <Notice tone="error" title={clockError} />}
      {!room.guests.some((g) => g.sessions.length) && (
        <Notice tone="info" title="本房间暂无钟单">
          钟房派钟后，技师和项目会自动显示在这里。
        </Notice>
      )}
      {room.guests.map((g) =>
        g.sessions.length ? (
          <Card key={g.visitId} className="p-5">
            <h2 className="text-sm font-semibold text-ink-2">手牌 {g.tagCode}</h2>
            {g.sessions.map((s) => {
              const left = s.plannedEnd ? Math.ceil((Date.parse(s.plannedEnd) - now) / 1000) : null;
              return (
                <div key={s.id} className="mt-3 border-t border-line pt-4">
                  {s.status === 'serving' && left !== null && (
                    <div className="flex flex-wrap items-center gap-3 text-pine">
                      <Timer className="size-6" />
                      {left < 0 ? '已超时' : '剩余'}
                      <strong className="num text-4xl">
                        {Math.floor(Math.abs(left) / 60)}:{String(Math.abs(left) % 60).padStart(2, '0')}
                      </strong>
                      <span className="text-sm text-ink-3">预计 {formatTime(s.plannedEnd!)} 下钟</span>
                    </div>
                  )}
                  <ul className="[&_button]:h-12 [&_button]:px-5 [&_button]:text-base">
                    <SessionRow
                      key={[s.status, s.clocks, s.minutes].join('-')}
                      s={s}
                      now={now}
                      canDispatch
                      canPost={can('frontdesk.operate')}
                      busy={clockBusy}
                      onClock={(a) => void clock(s, a)}
                      onExtend={() => setExtend(s.id)}
                    />
                  </ul>
                </div>
              );
            })}
          </Card>
        ) : null,
      )}
      {current && (
        <ExtendRoomDialog
          room={room}
          session={current}
          onClose={() => setExtend(null)}
          onDone={(board) => {
            setExtend(null);
            refresh(board);
          }}
        />
      )}
    </section>
  );
}
