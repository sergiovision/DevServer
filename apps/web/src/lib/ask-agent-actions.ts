/**
 * Pure helpers behind the Ask Agent approval card: readable labels for the
 * action kinds the worker can propose (`task_create`, `run_script`), the
 * card's state, and a safe preview of a proposal's arguments.
 *
 * Why it exists: the card used to print the raw kind and the raw params JSON,
 * so a credential an agent put into a proposal went straight onto the screen.
 * The preview reuses the history store's masking (`maskParams`), so what is
 * shown and what is saved are hidden by the same rules. Nothing here is a
 * security boundary — the worker validates every approved action again.
 */

import { maskParams, type ConversationAction } from './ask-agent-history';

export const ACTION_KIND_LABELS: Readonly<Record<string, string>> = {
  task_create: 'Create task',
  run_script: 'Run script',
};

/** A human label for an action kind; unknown kinds are de-snake-cased. */
export function actionLabel(kind: string): string {
  return ACTION_KIND_LABELS[kind] ?? kind.replace(/_/g, ' ');
}

export const RISK_COLOR: Readonly<Record<string, string>> = { low: 'info', medium: 'warning', high: 'danger' };

/** Longest string value shown in a preview before it is cut. */
export const PREVIEW_MAX_STRING = 400;

/** Arguments the worker binds to the proposal itself; noise in a preview. */
const HIDDEN_PARAMS = new Set(['session_id']);

/** `s` cut to `n` code points with a note of how much was dropped. */
export function capWithMarker(s: string, n: number): string {
  const chars = Array.from(s);
  if (chars.length <= n) return s;
  return `${chars.slice(0, n).join('')}… [${chars.length - n} more chars]`;
}

function capStrings(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return capWithMarker(value, PREVIEW_MAX_STRING);
  if (value === null || typeof value !== 'object' || depth > 16) return value;
  if (Array.isArray(value)) return value.map((item) => capStrings(item, depth + 1));
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, capStrings(item, depth + 1)]),
  );
}

/**
 * The params as the card shows them: secrets masked, long strings capped,
 * worker-bound keys omitted. Empty string when nothing is left to show.
 */
export function actionPreview(params: Record<string, unknown> | null | undefined): string {
  const visible = Object.fromEntries(
    Object.entries(params ?? {}).filter(([key]) => !HIDDEN_PARAMS.has(key)),
  );
  if (Object.keys(visible).length === 0) return '';
  return JSON.stringify(capStrings(maskParams(visible)), null, 2);
}

export type ActionCardState = 'open' | 'approved' | 'rejected' | 'stale';

/** Where a proposal stands: decided either way, expired with its conversation, or open. */
export function actionCardState(action: Pick<ConversationAction, 'decided' | 'stale'>): ActionCardState {
  if (action.decided === 'approve') return 'approved';
  if (action.decided === 'reject') return 'rejected';
  return action.stale ? 'stale' : 'open';
}
