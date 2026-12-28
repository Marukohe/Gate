import { useEffect, useState } from 'react';

// Coordinate first paint across independent requests without blocking on a slow or older Gate.
export function useInitialWait(pending: boolean) {
  const [expired, setExpired] = useState(false);
  useEffect(() => {
    if (!pending || expired) return;
    const timer = setTimeout(() => setExpired(true), 450);
    return () => clearTimeout(timer);
  }, [pending, expired]);
  return { waiting: pending && !expired, expired };
}
