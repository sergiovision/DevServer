'use client';

/**
 * A draggable divider between two panes, plus the hook that remembers the
 * sized pane's width (or height) per browser.
 *
 * Shared by the Sessions page (session list | transcript) and the Ideas page
 * (tree | editor). Styling lives in the global `.split-handle` rules: a thin
 * line with an invisible wider grab area that highlights on hover, focus and
 * drag. The clamp/parse arithmetic is in `lib/split-width.ts`.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { clampSize, parseStoredSize, resizeKeyAction } from '@/lib/split-width';

/**
 * The size of one resizable pane, remembered under `key` in localStorage.
 * Starts at `fallback` on the server and the first client render (so hydration
 * agrees), then adopts the stored value in an effect.
 */
export function usePaneWidth(
  key: string,
  fallback: number,
  min: number,
  max: number,
): [number, (w: number) => void] {
  const [width, setWidth] = useState(fallback);

  useEffect(() => {
    try {
      const stored = parseStoredSize(window.localStorage.getItem(key), { min, max });
      if (stored !== null) setWidth(stored);
    } catch {
      // storage disabled — the default stands
    }
  }, [key, min, max]);

  const set = useCallback(
    (w: number) => {
      const next = clampSize(w, { min, max });
      setWidth(next);
      try {
        window.localStorage.setItem(key, String(next));
      } catch {
        // storage disabled — still resizes for this visit
      }
    },
    [key, min, max],
  );

  return [width, set];
}

/**
 * Pointer events rather than mouse events so a touch drag works too; the
 * pointer is captured so a fast drag that leaves the handle keeps resizing.
 * Arrow keys (Shift for bigger steps) and Home/End resize from the keyboard,
 * which is what makes it a real `separator`.
 */
export function SplitHandle({
  width,
  onResize,
  min,
  max,
  label,
  orientation = 'vertical',
  className = '',
}: {
  width: number;
  onResize: (w: number) => void;
  min: number;
  max: number;
  label: string;
  orientation?: 'vertical' | 'horizontal';
  className?: string;
}) {
  const [active, setActive] = useState(false);
  const drag = useRef<{ startX: number; startY: number; startSize: number } | null>(null);
  const isHorizontal = orientation === 'horizontal';

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    drag.current = { startX: e.clientX, startY: e.clientY, startSize: width };
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // capture is best-effort; the drag still works while over the handle
    }
    setActive(true);
    e.preventDefault();
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!drag.current) return;
    const delta = isHorizontal ? e.clientY - drag.current.startY : e.clientX - drag.current.startX;
    onResize(drag.current.startSize + delta);
  };

  const endDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!drag.current) return;
    drag.current = null;
    setActive(false);
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // already released
    }
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const action = resizeKeyAction(e.key, orientation);
    if (action === null) return;
    const step = e.shiftKey ? 40 : 10;
    if (action === 'shrink') onResize(width - step);
    else if (action === 'grow') onResize(width + step);
    else if (action === 'min') onResize(min);
    else onResize(max);
    e.preventDefault();
  };

  return (
    <div
      role="separator"
      aria-orientation={orientation}
      aria-label={label}
      aria-valuenow={width}
      aria-valuemin={min}
      aria-valuemax={max}
      tabIndex={0}
      title="Drag to resize"
      className={`split-handle flex-shrink-0${isHorizontal ? ' horizontal' : ''}${
        active ? ' is-active' : ''
      }${className ? ` ${className}` : ''}`}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onKeyDown={onKeyDown}
    />
  );
}
