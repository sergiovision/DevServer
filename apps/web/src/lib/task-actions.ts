/**
 * The task page's action bar: which lifecycle actions exist for a task, and
 * where each one sits — one primary button chosen by status, at most three
 * small secondary buttons, everything else in the `⋯` menu.
 *
 * `availableTaskActions` is the single statement of each action's visibility
 * condition; `arrangeTaskActions` only places what it is given, so moving an
 * action between the bar and the menu can never hide it. Destructive actions
 * never sit on the bar: they are always the last items of the menu.
 */

export type TaskActionId =
  | 'back'
  | 'enqueue'
  | 'reopen'
  | 'cancel'
  | 'continue'
  | 'compact'
  | 'refreshGit'
  | 'repoLink'
  | 'forceReopen'
  | 'retire'
  | 'delete';

/** Irreversible or disruptive: never primary or secondary, always in the menu. */
export const DESTRUCTIVE_TASK_ACTIONS: ReadonlySet<TaskActionId> = new Set<TaskActionId>([
  'forceReopen',
  'retire',
  'delete',
]);

export const MAX_SECONDARY_ACTIONS = 3;

export interface TaskActionInput {
  status: string;
  repo_id?: number | null;
  repo_clone_url?: string | null;
}

const among = (status: string, list: readonly string[]) => list.includes(status);

export function availableTaskActions(task: TaskActionInput): TaskActionId[] {
  const s = task.status;
  const out: TaskActionId[] = ['back'];
  if (s === 'pending') out.push('enqueue');
  if (s === 'test') out.push('reopen');
  if (among(s, ['running', 'queued'])) out.push('cancel');
  if (among(s, ['running', 'queued', 'failed', 'blocked', 'cancelled', 'test'])) out.push('continue');
  if (among(s, ['running', 'failed', 'blocked', 'cancelled'])) out.push('compact');
  if (among(s, ['running', 'verifying', 'failed', 'queued'])) out.push('forceReopen');
  if (among(s, ['test', 'failed', 'cancelled'])) out.push('retire');
  out.push('delete');
  if (task.repo_clone_url) out.push('repoLink');
  if (task.repo_id) out.push('refreshGit');
  return out;
}

/**
 * The action an operator most likely wants next, by status. A status with
 * nothing to act on (verifying, retired) falls back to going back to the list,
 * so the bar always has exactly one primary.
 */
const PRIMARY_BY_STATUS: Record<string, TaskActionId> = {
  pending: 'enqueue',
  queued: 'cancel',
  running: 'cancel',
  failed: 'continue',
  blocked: 'continue',
  cancelled: 'continue',
  test: 'reopen',
};
const FALLBACK_PRIMARY: TaskActionId = 'back';

/** Order the remaining non-destructive actions compete for secondary slots. */
const SECONDARY_ORDER: TaskActionId[] = [
  'back',
  'continue',
  'cancel',
  'enqueue',
  'reopen',
  'compact',
  'refreshGit',
  'repoLink',
];

const MENU_ORDER: TaskActionId[] = [...SECONDARY_ORDER, 'forceReopen', 'retire', 'delete'];

export interface ArrangedTaskActions {
  primary: TaskActionId;
  secondary: TaskActionId[];
  /** Overflow first, destructive actions last. */
  menu: TaskActionId[];
}

function pickPrimary(status: string, have: ReadonlySet<TaskActionId>): TaskActionId {
  const preferred = PRIMARY_BY_STATUS[status];
  return preferred && have.has(preferred) ? preferred : FALLBACK_PRIMARY;
}

export function arrangeTaskActions(status: string, available: readonly TaskActionId[]): ArrangedTaskActions {
  const have = new Set(available);
  const primary = pickPrimary(status, have);
  const rest = SECONDARY_ORDER.filter((id) => have.has(id) && id !== primary);
  const secondary = rest.slice(0, MAX_SECONDARY_ACTIONS);
  const placed = new Set<TaskActionId>([primary, ...secondary]);
  const menu = MENU_ORDER.filter((id) => have.has(id) && !placed.has(id));
  return { primary, secondary, menu };
}
