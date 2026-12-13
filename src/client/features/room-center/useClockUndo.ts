import { useEffect, useRef, useState } from 'react';

/** 先留足五秒再发送，撤销不会碰钟单、账单或技师排位。组件卸载也取消等待。 */
export function useClockUndo() {
  const [seconds, setSeconds] = useState(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clear = () => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
  };
  useEffect(() => clear, []);
  const defer = (send: () => void) => {
    if (timer.current !== null) return;
    const deadline = performance.now() + 5000;
    function tick() {
      const remaining = deadline - performance.now();
      setSeconds(Math.max(0, Math.ceil(remaining / 1000)));
      if (remaining > 0) timer.current = setTimeout(tick, Math.min(remaining, 1000));
      else {
        timer.current = null;
        send();
      }
    }
    tick();
  };
  return {
    seconds,
    defer,
    undo: () => {
      clear();
      setSeconds(0);
    },
  };
}
