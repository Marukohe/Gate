import { useCallback, useEffect, useRef, useState } from 'react';
import { pinnedRowLimits } from '@/stores/ui-store';

// Drag the bottom edge of the pinned shortcuts to show more or fewer whole rows.
export function PinnedRowsHandle({ rows, rowHeight, onChange, onCommit }: {
  rows: number; rowHeight: () => number; onChange: (rows: number) => void; onCommit: () => void;
}) {
  const drag = useRef<{ pointerId: number; y: number; rows: number; height: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  const { min, max } = pinnedRowLimits;
  const finish = useCallback(() => {
    if (!drag.current) return;
    drag.current = null;
    setDragging(false);
    onCommit();
  }, [onCommit]);
  useEffect(() => {
    window.addEventListener('blur', finish);
    return () => window.removeEventListener('blur', finish);
  }, [finish]);
  return <div role="separator" tabIndex={0} aria-label="Resize pinned sessions" aria-orientation="horizontal"
    aria-controls="pinned-shortcuts" aria-valuemin={min} aria-valuemax={max} aria-valuenow={rows}
    aria-valuetext={`${rows} rows`} title="Drag to show more or fewer pinned sessions · Double-click to reset"
    className="pinned-resize-handle" data-dragging={dragging}
    onPointerDown={(event) => {
      if (!event.isPrimary || event.button !== 0) return;
      event.preventDefault();
      event.currentTarget.focus({ preventScroll: true });
      event.currentTarget.setPointerCapture(event.pointerId);
      drag.current = { pointerId: event.pointerId, y: event.clientY, rows, height: rowHeight() };
      setDragging(true);
    }}
    onPointerMove={(event) => {
      const current = drag.current;
      if (current?.pointerId === event.pointerId && current.height > 0) {
        onChange(current.rows + Math.round((event.clientY - current.y) / current.height));
      }
    }}
    onPointerUp={(event) => {
      if (drag.current?.pointerId !== event.pointerId) return;
      finish();
      event.currentTarget.releasePointerCapture(event.pointerId);
    }}
    onPointerCancel={finish} onLostPointerCapture={finish}
    onDoubleClick={() => { onChange(pinnedRowLimits.default); onCommit(); }}
    onKeyDown={(event) => {
      const delta = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
      if (!delta && event.key !== 'Home' && event.key !== 'End') return;
      event.preventDefault();
      onChange(event.key === 'Home' ? min : event.key === 'End' ? max : rows + delta);
      onCommit();
    }} />;
}
