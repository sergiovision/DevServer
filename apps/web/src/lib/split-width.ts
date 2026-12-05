/**
 * Pure size arithmetic for the draggable pane dividers (components/SplitHandle):
 * clamping a dragged or keyed size into its pane's bounds, and reading a size
 * remembered in localStorage back safely — a hand-edited or stale value must
 * never collapse a pane or push it off screen.
 */

export interface SizeBounds {
  min: number;
  max: number;
}

/** A size rounded to whole pixels and held inside `bounds`. */
export function clampSize(size: number, { min, max }: SizeBounds): number {
  return Math.min(max, Math.max(min, Math.round(size)));
}

/** A stored size, clamped; null when nothing usable was stored. */
export function parseStoredSize(raw: string | null | undefined, bounds: SizeBounds): number | null {
  if (raw == null || raw.trim() === '') return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return null;
  return clampSize(n, bounds);
}

export type ResizeKeyAction = 'shrink' | 'grow' | 'min' | 'max';

/**
 * What a key press on a divider does, given its orientation: Left/Up shrink
 * the sized pane, Right/Down grow it, Home/End jump to the bounds. Null for
 * any other key, which the handle then leaves alone.
 */
export function resizeKeyAction(
  key: string,
  orientation: 'vertical' | 'horizontal',
): ResizeKeyAction | null {
  const shrinkKey = orientation === 'vertical' ? 'ArrowLeft' : 'ArrowUp';
  const growKey = orientation === 'vertical' ? 'ArrowRight' : 'ArrowDown';
  if (key === shrinkKey) return 'shrink';
  if (key === growKey) return 'grow';
  if (key === 'Home') return 'min';
  if (key === 'End') return 'max';
  return null;
}
