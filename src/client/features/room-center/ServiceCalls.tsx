import { useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { BellRing, Check, ConciergeBell } from 'lucide-react';
import type { RoomServiceCall } from '@shared/room-service';
import { api, errorMessage, isRejected } from '../../lib/api';
import { useLivePoll } from '../../lib/livePoll';
import { useSession } from '../../lib/session';
import { formatTime, uuid } from '../../lib/utils';
import { Button } from '../../components/ui';
import { useToast } from '../../components/Toast';
import { callsKey } from '../technicians/useTechnicianUpdates';
import { roomUrl } from './queries';

export function CallService({ spaceId, code }: { spaceId: number; code: string }) {
  const { staff, store } = useSession();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const pending = `yuzu.room-call.${store.id}.${staff.id}.${spaceId}`;
  const [retry, setRetry] = useState(() => {
    try {
      return !!localStorage.getItem(pending);
    } catch {
      return false;
    }
  });
  const call = async () => {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    try {
      const clientKey = localStorage.getItem(pending) ?? uuid();
      localStorage.setItem(pending, clientKey);
      if (localStorage.getItem(pending) !== clientKey) throw new Error('无法保存呼叫编号，请检查浏览器存储');
      await api.post(roomUrl(spaceId, 'call'), { clientKey });
      localStorage.removeItem(pending);
      setRetry(false);
      toast({ tone: 'success', title: `${code}房已呼叫服务顾问` });
    } catch (e) {
      if (isRejected(e)) localStorage.removeItem(pending);
      setRetry(!isRejected(e));
      toast({ tone: 'error', title: '呼叫未确认', body: errorMessage(e) });
    } finally {
      sending.current = false;
      setBusy(false);
    }
  };
  return (
    <Button size="lg" icon={<ConciergeBell className="size-5" />} onClick={() => void call()} loading={busy} data-testid="room-call">
      {retry ? '重试呼叫' : '呼叫服务'}
    </Button>
  );
}

function CallAlert({ call }: { call: RoomServiceCall }) {
  const { store } = useSession();
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const close = async () => {
    setBusy(true);
    try {
      await api.post(`/api/room-center/calls/${call.id}/close`);
      qc.setQueryData<RoomServiceCall[]>(callsKey(store.id), (list) => list?.filter((c) => c.id !== call.id));
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div role="alert" data-testid={`room-call-${call.roomCode}`} className="rounded-xl border border-line-strong bg-card px-4 py-3 shadow-lg">
      <div className="flex items-center gap-3">
        <span className="flex size-10 shrink-0 items-center justify-center rounded-full bg-yuzu text-ink">
          <BellRing className="size-5" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="text-base font-bold text-ink">{call.roomCode}房呼叫服务顾问</div>
          <div className="num text-[13px] text-ink-3">{formatTime(call.calledAt)}</div>
        </div>
        <Button icon={<Check className="size-4" />} loading={busy} onClick={() => void close()} aria-label={`关闭${call.roomCode}房呼叫`}>
          关闭
        </Button>
      </div>
      {error && <p className="mt-2 text-sm text-clay">{error}</p>}
    </div>
  );
}

export function ServiceCalls() {
  const { store } = useSession();
  const calls = useQuery({ queryKey: callsKey(store.id), queryFn: () => api.get<RoomServiceCall[]>('/api/room-center/calls') });
  useLivePoll(
    async () => {
      await calls.refetch({ cancelRefetch: false });
    },
    [store.id],
    { intervalMs: 10000, delayMs: 10000 },
  );
  return (
    <aside className="fixed right-4 top-4 z-[100] max-h-[85vh] w-[min(24rem,calc(100vw-2rem))] space-y-2 overflow-y-auto" aria-label="服务顾问呼叫">
      {calls.data?.map((call) => (
        <CallAlert key={call.id} call={call} />
      ))}
      {calls.isError && <Button onClick={() => void calls.refetch()}>服务呼叫同步失败，点击重试</Button>}
    </aside>
  );
}
