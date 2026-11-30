import { useEffect, useState } from 'react';

export function useScheduleSupport(base: string, connected: boolean) {
  const [supportedBase, setSupportedBase] = useState<string>();

  useEffect(() => {
    if (!connected) return;
    const controller = new AbortController();
    // Older Gates can support new-session schedules without accepting session-bound schedules.
    void fetch(`/api${base}/schedules`, { method: 'OPTIONS', signal: controller.signal })
      .then((response) => response.ok && !!response.headers.get('Allow')?.split(',').some((method) => method.trim() === 'POST'))
      .catch(() => false)
      .then((supported) => {
        if (!controller.signal.aborted) setSupportedBase(supported ? base : undefined);
      });
    return () => controller.abort();
  }, [base, connected]);

  return supportedBase === base;
}
