import { useSyncExternalStore } from 'react';

const subscribeViewport = (callback: () => void) => {
  window.addEventListener('resize', callback);
  return () => window.removeEventListener('resize', callback);
};

const viewportSnapshot = () => window.innerWidth;

export function useViewport() {
  const width = useSyncExternalStore(subscribeViewport, viewportSnapshot);
  return { width, mobile: width < 768, compact: width < 1200 };
}
