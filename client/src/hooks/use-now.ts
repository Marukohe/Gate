import { useEffect, useState } from 'react';

/** The current time for texts such as "12 min", refreshed twice a minute while the component is on screen. */
export function useNow() {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}
