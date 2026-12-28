import { useSyncExternalStore } from 'react';

// Touch screens cannot hover, so controls that appear under the pointer need a visible button there. index.css uses the same query.
const touch = matchMedia('(pointer: coarse), (hover: none)');
const subscribe = (change: () => void) => {
  touch.addEventListener('change', change);
  return () => touch.removeEventListener('change', change);
};
export const useTouch = () => useSyncExternalStore(subscribe, () => touch.matches);
