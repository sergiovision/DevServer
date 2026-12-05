'use client';

/**
 * Claude and OpenAI Codex session observatory.
 *
 * Watches every Claude Code and Codex session on the worker host and replays
 * its transcript (components/sessions/SessionTranscript.tsx). Master–detail:
 * both CLIs' lists are merged and grouped by task — or, for a session with no
 * task, by its working folder — so a retried or failed-over task reads as one
 * row with its sessions underneath (lib/session-groups.ts). A draggable
 * divider sizes the list; the transcript has its own light/dark toggle.
 */

import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import Link from 'next/link';
import {
  CCard,
  CCardBody,
  CButton,
  CBadge,
  CSpinner,
  CFormInput,
  CFormCheck,
  CPopover,
} from '@coreui/react-pro';
import CIcon from '@coreui/icons-react';
import { cilCheckAlt, cilCopy, cilInfo, cilMoon, cilSun, cilSync, cilTerminal, cilTrash } from '@coreui/icons';
import { EmptyState } from '@/components/EmptyState';
import { SplitHandle, usePaneWidth } from '@/components/SplitHandle';
import { api, isApiError } from '@/lib/api-client';
import { STATUS_COLORS, type TaskStatus } from '@/lib/types';
import {
  folderName,
  groupSessionsByTask,
  mergeProviderSessions,
  type ProviderSession,
  type SessionProvider,
} from '@/lib/session-groups';
import {
  TRANSCRIPT_THEME_KEY,
  nextTranscriptTheme,
  parseTranscriptTheme,
  type TranscriptTheme,
} from '@/lib/transcript-theme';
import {
  LIST_POLL_MS,
  SessionStyles,
  TranscriptBody,
  ago,
  copyText,
  formatTokens,
  panelError,
  statusColor,
  useTranscript,
  useTranscriptRows,
  type PanelError,
  type SessionRow,
} from './SessionTranscript';
import { ORIGIN_BADGE, PROVIDER_LABEL, ProviderIcon, TASK_KEY_BADGE } from './session-badges';

/** Every CLI the observatory lists, in the order their errors are reported. */
const PROVIDERS: readonly SessionProvider[] = ['claude', 'codex'];

const STATE_DIR: Record<SessionProvider, { dir: string; env: string; homeKey: 'claude_home' | 'codex_home' }> = {
  claude: { dir: '~/.claude', env: 'CLAUDE_HOME', homeKey: 'claude_home' },
  codex: { dir: '~/.codex', env: 'CODEX_HOME', homeKey: 'codex_home' },
};

const LIST_WIDTH_KEY = 'devserver.sessions.listWidth';
const LIST_WIDTH_DEFAULT = 300;
const LIST_WIDTH_MIN = 200;
const LIST_WIDTH_MAX = 640;

type Row = ProviderSession<SessionRow>;

interface SessionListBody {
  sessions?: unknown;
  home_exists?: boolean;
  claude_home?: string;
  codex_home?: string;
}

interface ProviderList {
  provider: SessionProvider;
  rows: SessionRow[];
  error: PanelError | null;
}

// ─── Session lists ───────────────────────────────────────────────────────────

/** One CLI's list; a failure is reported on the result rather than thrown. */
async function fetchProviderList(provider: SessionProvider, previous: SessionRow[]): Promise<ProviderList> {
  try {
    const body = (await api.get<SessionListBody | null>(`/api/${provider}-sessions?limit=80`)) ?? {};
    const dir = STATE_DIR[provider];
    return {
      provider,
      rows: Array.isArray(body.sessions) ? (body.sessions as SessionRow[]) : [],
      error:
        body.home_exists === false
          ? {
              error: `${PROVIDER_LABEL[provider]} state directory not found`,
              hint:
                `Looked in ${body[dir.homeKey] ?? dir.dir}. In Docker, bind-mount the host's ` +
                `${dir.dir} read-only and set ${dir.env} to the mount point.`,
            }
          : null,
    };
  } catch (err) {
    // A route error clears that CLI's rows; an unreachable server keeps them.
    const keep = !(isApiError(err) && !err.isNetworkError);
    return {
      provider,
      rows: keep ? previous : [],
      error: panelError(err, 'The Next.js server could not be reached.'),
    };
  }
}

/**
 * Both CLIs' session lists, polled together and merged. One failing CLI does
 * not hide the other; its error is listed alongside.
 */
function useSessionLists() {
  const [lists, setLists] = useState<ProviderList[]>([]);
  const [loading, setLoading] = useState(true);
  const listsRef = useRef(lists);
  listsRef.current = lists;

  const load = useCallback(async () => {
    try {
      const prev = listsRef.current;
      const next = await Promise.all(
        PROVIDERS.map((p) => fetchProviderList(p, prev.find((l) => l.provider === p)?.rows ?? [])),
      );
      setLists(next);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
    const id = setInterval(load, LIST_POLL_MS);
    return () => clearInterval(id);
  }, [load]);

  const sessions = useMemo(() => mergeProviderSessions(lists), [lists]);
  const errors = useMemo(() => lists.flatMap((l) => (l.error ? [l.error] : [])), [lists]);
  return { sessions, errors, loading, reload: load };
}

/**
 * The transcript pane's own light/dark scheme, remembered across visits.
 * Dark on the server and the first client render (so hydration agrees).
 */
function useTranscriptTheme(): [TranscriptTheme, () => void] {
  const [theme, setTheme] = useState<TranscriptTheme>('dark');
  useEffect(() => {
    try {
      setTheme(parseTranscriptTheme(window.localStorage.getItem(TRANSCRIPT_THEME_KEY)));
    } catch {
      // storage disabled — dark stands
    }
  }, []);
  const toggle = useCallback(() => {
    setTheme((prev) => {
      const next = nextTranscriptTheme(prev);
      try {
        window.localStorage.setItem(TRANSCRIPT_THEME_KEY, next);
      } catch {
        // storage disabled — still switches for this visit
      }
      return next;
    });
  }, []);
  return [theme, toggle];
}

// ─── Session list panel (master: task rows; detail: their sessions) ─────────

function StatusDot({ live, busy, color }: { live: boolean; busy: boolean; color: string }) {
  return (
    <span
      className={live ? 'indicator-live' : undefined}
      style={{
        display: 'inline-block',
        width: 8,
        height: 8,
        minWidth: 8,
        borderRadius: '50%',
        backgroundColor: color,
        animation: busy ? 'session-pulse 2s ease-in-out infinite' : 'none',
      }}
    />
  );
}

function ProviderChip({ provider }: { provider: SessionProvider }) {
  return (
    <CBadge
      color="light"
      textColor="dark"
      shape="rounded-pill"
      className="d-inline-flex align-items-center gap-1 border fw-normal"
      style={{ fontSize: '0.62rem' }}
    >
      <ProviderIcon provider={provider} size={11} />
      {PROVIDER_LABEL[provider]}
    </CBadge>
  );
}

function SessionList({
  sessions,
  selected,
  onSelect,
  liveOnly,
  onLiveOnly,
  filter,
  onFilter,
}: {
  sessions: Row[];
  selected: { provider: SessionProvider; id: string } | null;
  onSelect: (provider: SessionProvider, id: string) => void;
  liveOnly: boolean;
  onLiveOnly: (v: boolean) => void;
  filter: string;
  onFilter: (v: string) => void;
}) {
  const groups = useMemo(() => groupSessionsByTask(sessions), [sessions]);
  // A group opens on a click of its caret; the one holding the selected
  // session is open until the operator closes it.
  const [toggled, setToggled] = useState<Record<string, boolean>>({});
  const isSelected = (s: Row) => !!selected && s.provider === selected.provider && s.session_id === selected.id;

  return (
    <div className="d-flex flex-column h-100">
      <div className="d-flex align-items-center gap-2 mb-2">
        <CFormInput size="sm" placeholder="Filter…" value={filter} onChange={(e) => onFilter(e.target.value)} />
        <CFormCheck
          id="sessions-live-only"
          label="Live"
          className="flex-shrink-0 small"
          checked={liveOnly}
          onChange={(e) => onLiveOnly(e.target.checked)}
        />
      </div>

      <div className="flex-grow-1" style={{ overflowY: 'auto', minHeight: 0 }} role="tree" aria-label="Tasks and their sessions">
        {groups.length === 0 && <EmptyState compact className="px-2" title="No sessions match" />}
        {groups.map((g) => {
          const head = g.current;
          const holdsSelection = g.sessions.some(isSelected);
          // A task row, or several task-less sessions in one folder, opens
          // onto its sessions; a lone session is its own row.
          const hasDetails = g.taskKey !== null || g.sessions.length > 1;
          const open = hasDetails && (toggled[g.key] ?? holdsSelection);
          const origin = ORIGIN_BADGE[head.origin] ?? ORIGIN_BADGE.external;
          const folder = folderName(head.cwd);
          const heading = g.taskKey ? head.label : folder || head.label;
          const subtitle = g.taskKey ? folder || null : !hasDetails && folder && head.label !== folder ? head.label : null;
          const toggle = () => setToggled((prev) => ({ ...prev, [g.key]: !open }));

          return (
            <div
              key={g.key}
              role="treeitem"
              aria-expanded={hasDetails ? open : undefined}
              aria-selected={!hasDetails && holdsSelection}
            >
              <div
                onClick={() => {
                  onSelect(head.provider, head.session_id);
                  if (hasDetails && !open) setToggled((prev) => ({ ...prev, [g.key]: true }));
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    onSelect(head.provider, head.session_id);
                  } else if (hasDetails && (e.key === 'ArrowRight' || e.key === 'ArrowLeft')) {
                    e.preventDefault();
                    setToggled((prev) => ({ ...prev, [g.key]: e.key === 'ArrowRight' }));
                  }
                }}
                role="button"
                tabIndex={0}
                className={`session-list-row w-100 text-start rounded mb-1 p-2${
                  holdsSelection && (!open || !hasDetails)
                    ? ' bg-primary-subtle'
                    : holdsSelection
                      ? ' bg-body-tertiary'
                      : ''
                }`}
                style={{ cursor: 'pointer' }}
              >
                <div className="d-flex align-items-center gap-2">
                  {hasDetails ? (
                    <button
                      type="button"
                      className="btn btn-link p-0 text-body-secondary text-decoration-none lh-1 flex-shrink-0"
                      style={{ width: 12, fontSize: '0.7rem' }}
                      aria-label={open ? 'Collapse sessions' : 'Expand sessions'}
                      onClick={(e) => {
                        e.stopPropagation();
                        toggle();
                      }}
                    >
                      {open ? '▾' : '▸'}
                    </button>
                  ) : (
                    <span style={{ width: 12 }} className="flex-shrink-0" />
                  )}
                  <StatusDot live={g.live} busy={head.status === 'busy'} color={statusColor(head)} />
                  <span className="text-truncate fw-semibold" style={{ fontSize: '0.82rem' }} title={head.cwd || undefined}>
                    {heading}
                  </span>
                  <span className="ms-auto text-body-secondary flex-shrink-0" style={{ fontSize: '0.7rem' }}>
                    {ago(g.idleSeconds)}
                  </span>
                </div>

                {subtitle && (
                  <div className="text-truncate text-body-secondary" style={{ fontSize: '0.72rem', paddingLeft: 36 }} title={subtitle}>
                    {subtitle}
                  </div>
                )}

                <div className="d-flex align-items-center gap-1 flex-wrap mt-1" style={{ paddingLeft: 20 }}>
                  {!g.taskKey && (
                    <>
                      <CBadge color={origin.color} shape="rounded-pill" style={{ fontSize: '0.62rem' }}>
                        {origin.label}
                      </CBadge>
                      <ProviderChip provider={head.provider} />
                    </>
                  )}
                  {head.task_key && (
                    <CBadge shape="rounded-pill" style={{ fontSize: '0.62rem', ...TASK_KEY_BADGE }}>
                      {head.task_key}
                    </CBadge>
                  )}
                  {/* `task_status` is set only when the worker resolved the
                      session to a real task row, so a console or external
                      session never carries one. */}
                  {head.task_status && (
                    <CBadge
                      color={STATUS_COLORS[head.task_status as TaskStatus] ?? 'secondary'}
                      style={{ fontSize: '0.62rem' }}
                      title={`Task status: ${head.task_status}`}
                    >
                      {head.task_status}
                    </CBadge>
                  )}
                  {head.repo_name && (
                    <CBadge color="light" className="text-dark" shape="rounded-pill" style={{ fontSize: '0.62rem' }}>
                      {head.repo_name}
                    </CBadge>
                  )}
                  {hasDetails && (
                    <span className="text-body-secondary" style={{ fontSize: '0.68rem' }}>
                      Sessions: {g.sessions.length}
                    </span>
                  )}
                </div>
              </div>

              {open && (
                <div role="group" className="mb-1" style={{ marginLeft: 18, borderLeft: '2px solid var(--cui-border-color)' }}>
                  {g.sessions.map((s) => {
                    const active = isSelected(s);
                    return (
                      <div
                        key={`${s.provider}:${s.session_id}`}
                        role="treeitem"
                        aria-selected={active}
                        tabIndex={0}
                        onClick={() => onSelect(s.provider, s.session_id)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            onSelect(s.provider, s.session_id);
                          }
                        }}
                        className={`session-list-row d-flex align-items-center gap-2 rounded ms-1 mb-1 px-2 py-1${
                          active ? ' bg-primary-subtle' : ''
                        }`}
                        style={{ cursor: 'pointer', fontSize: '0.76rem' }}
                        title={s.label}
                      >
                        <StatusDot live={s.live} busy={s.status === 'busy'} color={statusColor(s)} />
                        <ProviderChip provider={s.provider} />
                        <span className="text-truncate text-body-secondary">{s.label}</span>
                        <span className="ms-auto text-body-secondary flex-shrink-0" style={{ fontSize: '0.7rem' }}>
                          {ago(s.idle_seconds)}
                        </span>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ─── Transcript panel ────────────────────────────────────────────────────────

function TranscriptPanel({
  session,
  onDelete,
  deleting,
}: {
  session: Row | null;
  onDelete: () => void;
  deleting: boolean;
}) {
  const provider = session?.provider ?? 'claude';
  const { events, error, loading, lastUpdated, truncatedHead, refresh } = useTranscript(
    session?.session_id ?? null,
    provider,
  );
  const { rows, stats } = useTranscriptRows(events);
  const [theme, toggleTheme] = useTranscriptTheme();
  const [copied, setCopied] = useState(false);

  // Reset the copy confirmation when the operator switches sessions, or the
  // tick would claim the id on screen is the one on the clipboard.
  useEffect(() => setCopied(false), [session?.session_id]);

  const copySessionId = useCallback(async () => {
    if (!session) return;
    if (!(await copyText(session.session_id))) return; // leave the button untouched
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }, [session]);

  if (!session) {
    return (
      <div className="d-flex flex-column align-items-center justify-content-center h-100 text-body-secondary">
        <CIcon icon={cilTerminal} size="xl" className="mb-2 opacity-50" />
        <span className="small">Select a session to watch its transcript.</span>
      </div>
    );
  }

  return (
    <div className="d-flex flex-column h-100">
      {/* Refresh leads the row and Delete ends it, as far apart as the bar
          allows: one is routine, the other throws the transcript away. */}
      <div className="d-flex align-items-center gap-2 mb-2 flex-wrap">
        <CButton size="sm" color="secondary" variant="ghost" onClick={refresh} title="Reload transcript">
          <CIcon icon={cilSync} />
        </CButton>
        <StatusDot
          live={session.live}
          busy={session.status === 'busy' && !error}
          color={error ? '#dc3545' : statusColor(session)}
        />
        <ProviderIcon provider={session.provider} />
        <span className="fw-semibold">{session.label}</span>
        {session.task_key &&
          (session.task_id ? (
            <Link href={`/tasks/${session.task_id}`} className="text-decoration-none">
              <CBadge shape="rounded-pill" style={TASK_KEY_BADGE}>
                {session.task_key}
              </CBadge>
            </Link>
          ) : (
            <CBadge shape="rounded-pill" style={TASK_KEY_BADGE}>
              {session.task_key}
            </CBadge>
          ))}

        {/* Wraps like the row around it, and the id is the one item allowed
            to truncate, so a narrow window never pushes the buttons off the
            end. The full id stays in the tooltip and on the clipboard. */}
        <div className="ms-auto d-flex align-items-center gap-2 flex-wrap justify-content-end" style={{ minWidth: 0 }}>
          {/* The session id is what `--resume` and every log grep want, so it
              is on screen verbatim and selectable. */}
          <code
            className="text-body-secondary small user-select-all text-truncate"
            style={{ fontSize: '0.72rem', minWidth: 0 }}
            title={session.session_id}
          >
            {session.session_id}
          </code>
          <CPopover
            trigger="click"
            placement="bottom"
            content={
              <div className="small" style={{ maxWidth: 320 }}>
                {session.git_branch && (
                  <div>
                    <span className="text-body-secondary">Branch:</span> <strong>{session.git_branch}</strong>
                  </div>
                )}
                {session.version && (
                  <div>
                    <span className="text-body-secondary">Version:</span> v{session.version}
                  </div>
                )}
                {session.pid && (
                  <div>
                    <span className="text-body-secondary">PID:</span> {session.pid}
                  </div>
                )}
                {session.repo_name && (
                  <div>
                    <span className="text-body-secondary">Repository:</span> {session.repo_name}
                  </div>
                )}
                <div>
                  <span className="text-body-secondary">Usage:</span> {stats.turns} turn{stats.turns !== 1 ? 's' : ''} ·{' '}
                  {formatTokens(stats.outTok)} out · {formatTokens(stats.cacheTok)} cached
                </div>
                <div>
                  <span className="text-body-secondary">Updated:</span>{' '}
                  {lastUpdated
                    ? lastUpdated.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
                    : '—'}
                </div>
                {session.started_at && (
                  <div>
                    <span className="text-body-secondary">Started:</span>{' '}
                    {new Date(session.started_at).toLocaleString()}
                  </div>
                )}
                {session.cwd && (
                  <div className="text-break">
                    <span className="text-body-secondary">Folder:</span> {session.cwd}
                  </div>
                )}
              </div>
            }
          >
            <CButton size="sm" color="secondary" variant="ghost" title="Session info">
              <CIcon icon={cilInfo} />
            </CButton>
          </CPopover>
          {/* Re-themes the transcript pane only, not the app. */}
          <CButton
            size="sm"
            color="secondary"
            variant="ghost"
            onClick={toggleTheme}
            title={theme === 'light' ? 'Dark transcript' : 'Light transcript'}
            aria-label="Toggle transcript colours"
          >
            <CIcon icon={theme === 'light' ? cilMoon : cilSun} />
          </CButton>
          <CButton
            size="sm"
            color={copied ? 'success' : 'secondary'}
            variant="ghost"
            onClick={copySessionId}
            title={`Copy session ID\n${session.session_id}`}
          >
            <CIcon icon={copied ? cilCheckAlt : cilCopy} />
          </CButton>
          {/* Destructive and irreversible — hence danger, a confirm in the
              handler, and a hard block while the session is still running.
              Only Claude sessions can be deleted; Codex rollouts are read-only. */}
          {session.provider === 'claude' && (
            <CButton
              size="sm"
              color="danger"
              variant="ghost"
              onClick={onDelete}
              disabled={deleting || session.live}
              title={session.live ? 'Stop the session before deleting it' : 'Delete this session from disk — permanent'}
            >
              {deleting ? <CSpinner size="sm" /> : <CIcon icon={cilTrash} />}
            </CButton>
          )}
        </div>
      </div>

      <TranscriptBody
        rows={rows}
        count={events.length}
        loading={loading}
        error={error}
        truncatedHead={truncatedHead}
        theme={theme}
      />
    </div>
  );
}

// ─── Main view ───────────────────────────────────────────────────────────────

export function SessionsView() {
  const { sessions, errors, loading, reload } = useSessionLists();
  const [selected, setSelected] = useState<{ provider: SessionProvider; id: string } | null>(null);
  const [liveOnly, setLiveOnly] = useState(false);
  const [filter, setFilter] = useState('');
  const [deleting, setDeleting] = useState(false);
  const [actionError, setActionError] = useState<PanelError | null>(null);
  const [listWidth, setListWidth] = usePaneWidth(LIST_WIDTH_KEY, LIST_WIDTH_DEFAULT, LIST_WIDTH_MIN, LIST_WIDTH_MAX);

  const visible = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return sessions.filter((s) => {
      if (liveOnly && !s.live) return false;
      if (!q) return true;
      return [s.label, s.cwd, s.repo_name, s.task_key, s.git_branch, s.origin, PROVIDER_LABEL[s.provider]].some((v) =>
        (v ?? '').toLowerCase().includes(q),
      );
    });
  }, [sessions, liveOnly, filter]);

  // With nothing selected, or the selection gone from the list, open the
  // first master row's session: live first, then the newest.
  useEffect(() => {
    if (visible.length === 0) return;
    const stillThere =
      selected !== null && visible.some((s) => s.session_id === selected.id && s.provider === selected.provider);
    if (!stillThere) {
      const first = groupSessionsByTask(visible)[0].current;
      setSelected({ provider: first.provider, id: first.session_id });
    }
  }, [visible, selected]);

  const select = useCallback((provider: SessionProvider, id: string) => {
    setSelected({ provider, id });
    setActionError(null);
  }, []);

  const current =
    (selected && sessions.find((s) => s.session_id === selected.id && s.provider === selected.provider)) ?? null;
  const liveCount = sessions.filter((s) => s.live).length;

  const handleDelete = useCallback(async () => {
    if (!current || current.provider !== 'claude') return;
    // Deliberately spells out what goes and that it cannot be undone: the
    // button sits next to routine controls but this one destroys operator data.
    const ok = window.confirm(
      `Delete session "${current.label}" from disk?\n\n` +
        'This erases its transcript, session-env and file-history under ~/.claude. It cannot be undone.',
    );
    if (!ok) return;

    setDeleting(true);
    try {
      const data =
        (await api.delete<{ errors?: unknown } | null>(
          `/api/claude-sessions/${encodeURIComponent(current.session_id)}`,
        )) ?? {};
      const errs: string[] = Array.isArray(data.errors) ? (data.errors as string[]) : [];
      setActionError(
        errs.length > 0 ? { error: 'Session partly deleted', hint: `Could not remove: ${errs.join('; ')}` } : null,
      );
      // Drop the selection so the auto-select effect lands on the next
      // session once the reloaded list arrives.
      setSelected(null);
      await reload();
    } catch (err) {
      setActionError(panelError(err, 'Nothing was deleted.', 'Delete failed'));
    } finally {
      setDeleting(false);
    }
  }, [current, reload]);

  return (
    <>
      <div className="d-flex align-items-center gap-2 mb-2">
        <h5 className="mb-0">Sessions</h5>
        <span className="text-body-secondary small">
          {liveCount} live · {sessions.length} on this host
        </span>
      </div>

      {[actionError, ...errors]
        .filter((e): e is PanelError => e !== null)
        .map((e, i) => (
          <div key={i} className="alert alert-warning py-1 px-2 mb-2">
            <div className="fw-semibold small">{e.error}</div>
            {e.hint && <div className="small">{e.hint}</div>}
          </div>
        ))}

      <CCard>
        <CCardBody className="p-2">
          {/* Sized against the shell's dense padding: header, footer,
              container/card padding and this page's own heading row. */}
          <div className="d-flex gap-2" style={{ height: 'calc(100vh - 180px)', minHeight: 420 }}>
            <div className="flex-shrink-0" style={{ width: listWidth, minWidth: LIST_WIDTH_MIN }}>
              {loading && sessions.length === 0 ? (
                <div className="d-flex align-items-center gap-2 p-2">
                  <CSpinner size="sm" />
                  <span className="text-body-secondary small">Scanning…</span>
                </div>
              ) : (
                <SessionList
                  sessions={visible}
                  selected={selected}
                  onSelect={select}
                  liveOnly={liveOnly}
                  onLiveOnly={setLiveOnly}
                  filter={filter}
                  onFilter={setFilter}
                />
              )}
            </div>

            <SplitHandle
              width={listWidth}
              onResize={setListWidth}
              min={LIST_WIDTH_MIN}
              max={LIST_WIDTH_MAX}
              label="Resize session list"
            />

            <div className="flex-grow-1" style={{ minWidth: 0 }}>
              <TranscriptPanel session={current} onDelete={handleDelete} deleting={deleting} />
            </div>
          </div>
        </CCardBody>
      </CCard>

      <SessionStyles />
    </>
  );
}
