/**
 * Escape closes a popup while `active` — for custom menus and drawers that
 * get no Escape handling from CoreUI.
 *
 * Why it exists: several popups can be stacked (a menu inside the Ask Agent
 * drawer), and one press must close only the topmost. The listener runs in
 * the capture phase and claims the key (`preventDefault`); outer handlers
 * skip an event whose default was already prevented.
 */

import { useEffect, useRef } from 'react';

export function useEscapeToClose(active: boolean, onClose: () => void): void {
  const ref = useRef(onClose);
  ref.current = onClose;
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      e.preventDefault();
      ref.current();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [active]);
}
