import { useEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useSession } from '../../lib/session';

export const callsKey = (storeId: number) => ['room-service-calls', storeId] as const;

/** 只订阅当前门店的刷新信号。断网重连后补取快照，原有的看板定时校对仍然保留。 */
export function useTechnicianUpdates(enabled = true) {
  const { store, staff } = useSession();
  const qc = useQueryClient();
  useEffect(() => {
    if (!enabled || typeof EventSource === 'undefined') return;
    const feed = new EventSource('/api/technician-updates');
    feed.onmessage = ({ data }) => {
      if (data === 'calls' || data === 'ready') {
        const queryKey = callsKey(store.id);
        // 首次加载尚未返回时也要读到刚提交的新呼叫。
        void qc.cancelQueries({ queryKey }).then(() => qc.invalidateQueries({ queryKey }));
      }
      if (data === 'calls') return;
      void qc.invalidateQueries({ queryKey: ['frontdesk', 'technicians'] });
      for (const key of ['clockroom', 'tech-board', 'technician-admin', 'technician-ranking', 'room-center', 'bookings']) {
        void qc.invalidateQueries({ queryKey: [key] });
      }
    };
    return () => feed.close();
  }, [qc, enabled, store.id, staff.id]);
}
