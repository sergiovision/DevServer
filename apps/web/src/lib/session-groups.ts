/**
 * Sessions page master–detail grouping: one master row per task, with every
 * Claude and Codex session that ran for it underneath.
 *
 * The worker lists each CLI's sessions separately; this module merges those
 * lists and groups the rows, so a task that was retried (or failed over from
 * one vendor to the other) reads as one entry instead of being scattered.
 * Sessions with no task (console or external CLI runs) are grouped by the
 * title their row leads with — the working folder's name, else the session's
 * label — so every run in one folder sits under one row. Pure, so the grouping
 * is tested without a browser.
 */

/** The CLI whose transcript tree a session came from. */
export type SessionProvider = 'claude' | 'codex';

/** The fields of a session row that grouping reads. */
export interface GroupableSession {
  session_id: string;
  live: boolean;
  last_activity: number;
  idle_seconds: number;
  task_key: string | null;
  /** The working directory and the CLI's own label; they title a session with no task. */
  cwd?: string | null;
  label?: string | null;
}

/** A row tagged with the CLI whose list it came from. */
export type ProviderSession<S extends GroupableSession = GroupableSession> = S & {
  provider: SessionProvider;
};

export interface SessionGroup<S extends GroupableSession = GroupableSession> {
  /** `task:<key>`, `title:<title>` (no task) or `session:<provider>:<id>`. */
  key: string;
  taskKey: string | null;
  /** Live sessions first, then newest first. */
  sessions: ProviderSession<S>[];
  /** The session a click on the master row opens: the live one, else the newest. */
  current: ProviderSession<S>;
  live: boolean;
  lastActivity: number;
  idleSeconds: number;
}

/** Tag each provider's rows and merge them into one list. */
export function mergeProviderSessions<S extends GroupableSession>(
  lists: readonly { provider: SessionProvider; rows: readonly S[] }[],
): ProviderSession<S>[] {
  return lists.flatMap(({ provider, rows }) => rows.map((r) => ({ ...r, provider })));
}

function liveThenNewest(a: GroupableSession, b: GroupableSession): number {
  if (a.live !== b.live) return a.live ? -1 : 1;
  return b.last_activity - a.last_activity;
}

/**
 * The last path segment of a working directory ('' for none), whichever
 * separator the host wrote it with — Windows paths arrive verbatim.
 */
export function folderName(cwd: string | null | undefined): string {
  if (!cwd) return '';
  const trimmed = cwd.replace(/[\\/]+$/, '');
  const i = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  return i >= 0 ? trimmed.slice(i + 1) : trimmed;
}

/** The title a session with no task leads its row with: its folder, else its label. */
export function orphanTitle(s: Pick<GroupableSession, 'cwd' | 'label'>): string {
  return (folderName(s.cwd) || s.label || '').trim();
}

function groupKey(s: ProviderSession): string {
  if (s.task_key) return `task:${s.task_key}`;
  const title = orphanTitle(s);
  return title ? `title:${title.toLowerCase()}` : `session:${s.provider}:${s.session_id}`;
}

/** Group merged rows by task (or, with no task, by title); groups come live first, then newest. */
export function groupSessionsByTask<S extends GroupableSession>(
  rows: readonly ProviderSession<S>[],
): SessionGroup<S>[] {
  const byKey = new Map<string, ProviderSession<S>[]>();
  for (const r of rows) {
    const k = groupKey(r);
    const list = byKey.get(k);
    if (list) list.push(r);
    else byKey.set(k, [r]);
  }
  const groups: SessionGroup<S>[] = [];
  byKey.forEach((list, key) => {
    const sessions = [...list].sort(liveThenNewest);
    const current = sessions[0];
    groups.push({
      key,
      taskKey: current.task_key,
      sessions,
      current,
      live: sessions.some((s) => s.live),
      lastActivity: Math.max(...sessions.map((s) => s.last_activity)),
      idleSeconds: Math.min(...sessions.map((s) => s.idle_seconds)),
    });
  });
  return groups.sort((a, b) =>
    a.live !== b.live ? (a.live ? -1 : 1) : b.lastActivity - a.lastActivity,
  );
}
