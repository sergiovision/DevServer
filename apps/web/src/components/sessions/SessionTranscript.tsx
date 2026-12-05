'use client';

/**
 * The part of the Sessions page that turns a session id into a readable
 * conversation, kept apart from the master–detail chrome in SessionsView:
 *
 *   useTranscript()      byte-offset tail poll → normalised events
 *   useTranscriptRows()  events → React rows + turn/token stats
 *   <TranscriptBody/>    the scrollable pane, jump-to-bottom, error state
 *
 * Mechanically this is the Logs page — the same byte-offset tail, the same
 * 1.5s poll, the same auto-scroll — but a session is a conversation, so it
 * renders as user/assistant turns, thinking dimmed, and tool calls collapsed
 * to one row you can expand. The pane's colours come from the `--st-*`
 * palette in lib/transcript-theme.ts, so it can be read dark or light.
 */

import React, { useState, useEffect, useRef, useCallback, useMemo, useLayoutEffect } from 'react';
import { CBadge, CSpinner } from '@coreui/react-pro';
import CIcon from '@coreui/icons-react';
import { cilArrowBottom } from '@coreui/icons';
import { AskAgentMarkdown } from '../AskAgentMarkdown';
import { api, errorMessage, isApiError } from '@/lib/api-client';
import type { SessionProvider } from '@/lib/session-groups';
import { TRANSCRIPT_PALETTES, type TranscriptTheme } from '@/lib/transcript-theme';

// ─── Types (mirror services/claude_sessions.py) ──────────────────────────────

export interface SessionRow {
  session_id: string;
  cwd: string;
  label: string;
  git_branch: string | null;
  version: string | null;
  entrypoint: string | null;
  kind: string;
  pid: number | null;
  status: string; // 'busy' | 'idle' | 'active' | 'ended'
  live: boolean;
  started_at: string | null;
  last_activity: number;
  idle_seconds: number;
  size_bytes: number;
  task_id: number | null;
  task_key: string | null;
  task_status: string | null;
  repo_id: number | null;
  repo_name: string | null;
  origin: string; // 'devserver' | 'assistant' | 'console' | 'external'
}

export interface Ev {
  type: 'text' | 'thinking' | 'tool_call' | 'tool_result' | 'usage' | 'notice';
  ts?: string;
  sidechain?: boolean;
  // text / thinking / notice
  role?: 'user' | 'assistant';
  text?: string;
  truncated?: boolean;
  redacted?: string[] | null;
  model?: string;
  // tool_call
  id?: string;
  name?: string;
  summary?: string;
  // tool_result
  tool_use_id?: string;
  lines?: number;
  is_error?: boolean;
  // usage
  msg_id?: string;
  input_tokens?: number;
  output_tokens?: number;
  cache_read_tokens?: number;
  cache_write_tokens?: number;
}

/** An error as the panels show it: a headline and an optional how-to-fix. */
export interface PanelError {
  error: string;
  hint?: string;
}

/**
 * The panel's `{error, hint}` from a failed api call. The session routes
 * answer `{error, hint}` (no `detail`), so the client keeps that whole body in
 * `ApiError.detail`; an unreachable server gets the caller's own hint.
 */
export function panelError(err: unknown, unreachableHint: string, fallback = 'Request failed'): PanelError {
  if (isApiError(err) && !err.isNetworkError) {
    const body = err.detail;
    const hint = body && typeof body === 'object' ? (body as Record<string, unknown>).hint : undefined;
    return { error: err.message, hint: typeof hint === 'string' ? hint : undefined };
  }
  return { error: errorMessage(err, fallback), hint: unreachableHint };
}

interface TailBody {
  reset?: boolean;
  next_offset?: number;
  truncated_head?: boolean;
  events?: unknown;
}

export const LIST_POLL_MS = 5000;
export const TAIL_POLL_MS = 1500;
const UNREACHABLE_HINT = 'The Next.js server could not be reached.';

// ─── Small helpers ───────────────────────────────────────────────────────────

export function ago(seconds: number): string {
  if (seconds < 5) return 'now';
  if (seconds < 60) return `${Math.floor(seconds)}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86400)}d ago`;
}

export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

export function statusColor(s: Pick<SessionRow, 'status' | 'live'>): string {
  if (s.status === 'busy') return 'var(--app-session-busy, #198754)';
  if (s.live) return 'var(--app-session-live, #20c997)';
  if (s.status === 'idle') return 'var(--app-session-idle, #ffc107)';
  return '#6c757d';
}

/**
 * Copy `text`, returning whether it landed on the clipboard.
 *
 * The async Clipboard API only exists in a secure context, and the dashboard is
 * routinely served as plain http over a LAN address — where Chrome leaves
 * `navigator.clipboard` undefined and Safari rejects the write. So the
 * `execCommand` path is the norm here, not an exotic fallback: a throwaway
 * offscreen textarea, selected and copied inside the same user gesture (Safari
 * refuses otherwise), then removed. Focus is restored so the click does not
 * steal it from whatever the operator was on.
 */
export async function copyText(text: string): Promise<boolean> {
  if (typeof window === 'undefined') return false;

  if (window.isSecureContext && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // permission denied or a non-focused document — fall through
    }
  }

  const active = document.activeElement as HTMLElement | null;
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', ''); // stops the iOS keyboard from popping up
  // Off-screen rather than display:none — a hidden element cannot be selected.
  ta.style.cssText = 'position:fixed;top:0;left:-9999px;opacity:0;';
  document.body.appendChild(ta);
  try {
    ta.select();
    ta.setSelectionRange(0, text.length); // Safari ignores select() alone
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    document.body.removeChild(ta);
    active?.focus?.();
  }
}

// ─── Transcript tail ─────────────────────────────────────────────────────────

export function useTranscript(sessionId: string | null, provider: SessionProvider) {
  const [events, setEvents] = useState<Ev[]>([]);
  const [error, setError] = useState<PanelError | null>(null);
  const [loading, setLoading] = useState(false);
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null);
  const [truncatedHead, setTruncatedHead] = useState(false);

  const offsetRef = useRef(0);
  // Usage envelopes repeat across the lines of one assistant message; the
  // worker dedupes within a batch, this dedupes across polls.
  const seenUsageRef = useRef<Set<string>>(new Set());
  // One poll at a time: two overlapping polls read the same `since` offset and
  // would append the same events twice.
  const inFlightRef = useRef(false);
  // Bumped on every (re)start of the effect. A response from an older
  // generation — the previous session, or before a refresh — is dropped so it
  // can never write into the new session's offset/events.
  const genRef = useRef(0);
  const [refreshNonce, setRefreshNonce] = useState(0);

  useEffect(() => {
    const gen = ++genRef.current;
    const controller = new AbortController();
    const stale = () => gen !== genRef.current || controller.signal.aborted;

    inFlightRef.current = false;
    offsetRef.current = 0;
    seenUsageRef.current = new Set();
    setEvents([]);
    setTruncatedHead(false);
    setError(null);
    if (!sessionId) {
      setLoading(false);
      return () => controller.abort();
    }
    setLoading(true);

    const fetchTail = async () => {
      if (inFlightRef.current) return;
      inFlightRef.current = true;
      try {
        const data =
          (await api.get<TailBody | null>(
            `/api/${provider}-sessions/${encodeURIComponent(sessionId)}/tail?since=${offsetRef.current}`,
            { signal: controller.signal },
          )) ?? {};
        if (stale()) return;

        // The worker restarts us at 0 when the file shrank (rotated/restarted).
        if (data.reset) {
          seenUsageRef.current = new Set();
          setEvents([]);
        }
        offsetRef.current = data.next_offset ?? offsetRef.current;
        if (data.truncated_head) setTruncatedHead(true);

        const incoming: Ev[] = Array.isArray(data.events) ? (data.events as Ev[]) : [];
        const fresh = incoming.filter((e) => {
          if (e.type !== 'usage' || !e.msg_id) return true;
          if (seenUsageRef.current.has(e.msg_id)) return false;
          seenUsageRef.current.add(e.msg_id);
          return true;
        });

        setError(null);
        if (fresh.length > 0) {
          setEvents((prev) => (data.reset ? fresh : [...prev, ...fresh]));
          setLastUpdated(new Date());
        }
      } catch (err) {
        if (stale()) return; // aborted by a session switch / refresh / unmount
        setError(panelError(err, UNREACHABLE_HINT));
      } finally {
        // A stale request must not release the new generation's slot.
        if (!stale()) {
          inFlightRef.current = false;
          setLoading(false);
        }
      }
    };

    fetchTail();
    const id = setInterval(fetchTail, TAIL_POLL_MS);
    return () => {
      clearInterval(id);
      controller.abort();
    };
  }, [sessionId, provider, refreshNonce]);

  const refresh = useCallback(() => setRefreshNonce((n) => n + 1), []);

  return { events, error, loading, lastUpdated, truncatedHead, refresh };
}

// ─── Transcript event rows ───────────────────────────────────────────────────

function ToolRow({ call, result }: { call: Ev; result: Ev | undefined }) {
  const [open, setOpen] = useState(false);
  const failed = result?.is_error;
  return (
    <div className="mb-1">
      <button
        onClick={() => setOpen((v) => !v)}
        className="w-100 text-start border-0 bg-transparent p-0 d-flex align-items-center gap-2"
        style={{ cursor: result ? 'pointer' : 'default', color: 'var(--st-tool-fg)' }}
      >
        <span style={{ color: failed ? 'var(--st-error)' : 'var(--st-link)', minWidth: 14 }}>
          {result ? (open ? '▾' : '▸') : '·'}
        </span>
        <span style={{ color: failed ? 'var(--st-error)' : 'var(--st-tool-name)', minWidth: 72 }}>
          {call.name}
        </span>
        <span className="text-truncate flex-grow-1" style={{ color: 'var(--st-muted)' }}>
          {call.summary}
        </span>
        {result && (
          <span style={{ color: failed ? 'var(--st-error)' : 'var(--st-ok)', whiteSpace: 'nowrap' }}>
            {failed ? 'error' : `${result.lines} ln`}
          </span>
        )}
      </button>
      {open && result && (
        <pre
          style={{
            margin: '4px 0 8px 26px',
            padding: '6px 10px',
            background: 'var(--st-pre-bg)',
            borderRadius: 4,
            whiteSpace: 'pre-wrap',
            wordBreak: 'break-all',
            color: failed ? 'var(--st-error)' : 'var(--st-pre-fg)',
            maxHeight: 340,
            overflowY: 'auto',
          }}
        >
          {result.text}
          {result.truncated && <span style={{ color: 'var(--st-notice)' }}>{'\n… truncated'}</span>}
        </pre>
      )}
    </div>
  );
}

function ThinkingRow({ ev }: { ev: Ev }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="mb-2">
      <button
        onClick={() => setOpen((v) => !v)}
        className="border-0 bg-transparent p-0 d-flex align-items-center gap-2"
        style={{ cursor: 'pointer', color: 'var(--st-dim)', fontStyle: 'italic' }}
      >
        <span>{open ? '▾' : '▸'}</span>
        <span>thinking</span>
      </button>
      {open && (
        <div
          style={{
            margin: '4px 0 0 22px',
            color: 'var(--st-thinking)',
            fontStyle: 'italic',
            whiteSpace: 'pre-wrap',
          }}
        >
          {ev.text}
        </div>
      )}
    </div>
  );
}

function MessageRow({ ev }: { ev: Ev }) {
  const isUser = ev.role === 'user';
  return (
    <div
      className="mb-3"
      style={{
        borderLeft: `2px solid ${isUser ? '#0d6efd' : '#495057'}`,
        paddingLeft: 10,
        opacity: ev.sidechain ? 0.7 : 1,
      }}
    >
      <div
        className="d-flex align-items-center gap-2 mb-1"
        style={{ fontSize: '0.68rem', color: 'var(--st-dim)', textTransform: 'uppercase' }}
      >
        <span style={{ color: isUser ? 'var(--st-label-user)' : 'var(--st-label-assistant)' }}>
          {isUser ? 'user' : 'assistant'}
        </span>
        {ev.model && <span>{ev.model}</span>}
        {ev.sidechain && <span>subagent</span>}
        {ev.ts && <span>{new Date(ev.ts).toLocaleTimeString()}</span>}
        {ev.redacted && ev.redacted.length > 0 && (
          <CBadge color="warning" shape="rounded-pill" style={{ fontSize: '0.6rem' }}>
            redacted
          </CBadge>
        )}
      </div>
      <div style={{ color: 'var(--st-fg)' }} className="session-md">
        <AskAgentMarkdown text={ev.text ?? ''} />
      </div>
      {ev.truncated && <div style={{ color: 'var(--st-notice)' }}>… truncated</div>}
    </div>
  );
}

export interface TranscriptStats {
  turns: number;
  inTok: number;
  outTok: number;
  cacheTok: number;
}

/** Pair each tool_call with its result so they render as one collapsible row. */
export function useTranscriptRows(events: Ev[]): { rows: React.ReactNode[]; stats: TranscriptStats } {
  return useMemo(() => {
    const resultsById = new Map<string, Ev>();
    for (const e of events) {
      if (e.type === 'tool_result' && e.tool_use_id) resultsById.set(e.tool_use_id, e);
    }
    const claimed = new Set<string>();
    const out: React.ReactNode[] = [];
    let turns = 0;
    let inTok = 0;
    let outTok = 0;
    let cacheTok = 0;

    events.forEach((e, i) => {
      switch (e.type) {
        case 'usage':
          turns += 1;
          inTok += e.input_tokens ?? 0;
          outTok += e.output_tokens ?? 0;
          cacheTok += (e.cache_read_tokens ?? 0) + (e.cache_write_tokens ?? 0);
          break;
        case 'text':
          out.push(<MessageRow key={i} ev={e} />);
          break;
        case 'thinking':
          out.push(<ThinkingRow key={i} ev={e} />);
          break;
        case 'tool_call': {
          const result = e.id ? resultsById.get(e.id) : undefined;
          if (result && e.id) claimed.add(e.id);
          out.push(<ToolRow key={i} call={e} result={result} />);
          break;
        }
        case 'tool_result':
          // Orphan result (its call scrolled out of the loaded window).
          if (!e.tool_use_id || !claimed.has(e.tool_use_id)) {
            out.push(<ToolRow key={i} call={{ type: 'tool_call', name: 'result', summary: '' }} result={e} />);
          }
          break;
        case 'notice':
          out.push(
            <div key={i} style={{ color: 'var(--st-ok)', fontSize: '0.72rem' }} className="mb-1">
              {e.text}
            </div>,
          );
          break;
      }
    });

    return { rows: out, stats: { turns, inTok, outTok, cacheTok } };
  }, [events]);
}

// ─── Transcript body ─────────────────────────────────────────────────────────

/**
 * The scrollable transcript pane: sticks to the bottom while the operator is
 * already there, offers a jump-to-bottom puck once they scroll up. Grows to
 * fill its flex column.
 */
export function TranscriptBody({
  rows,
  count,
  loading,
  error,
  truncatedHead,
  theme,
}: {
  rows: React.ReactNode[];
  count: number;
  loading: boolean;
  error: PanelError | null;
  truncatedHead: boolean;
  theme: TranscriptTheme;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [atBottom, setAtBottom] = useState(true);

  useLayoutEffect(() => {
    const el = containerRef.current;
    if (el && atBottom) el.scrollTop = el.scrollHeight;
  }, [rows, atBottom]);

  const handleScroll = useCallback(() => {
    const el = containerRef.current;
    if (!el) return;
    setAtBottom(el.scrollHeight - el.scrollTop - el.clientHeight < 40);
  }, []);

  const scrollToBottom = useCallback(() => {
    const el = containerRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
      setAtBottom(true);
    }
  }, []);

  return (
    <>
      {error && (
        <div className="alert alert-danger py-2 px-3 mb-2">
          <div className="fw-semibold small">{error.error}</div>
          {error.hint && <div className="small">{error.hint}</div>}
        </div>
      )}

      <div className="position-relative flex-grow-1" style={{ minHeight: 0 }}>
        {loading && count === 0 && (
          <div className="d-flex align-items-center justify-content-center h-100">
            <CSpinner size="sm" className="me-2" />
            <span className="text-body-secondary small">Loading transcript…</span>
          </div>
        )}
        {!loading && count === 0 && !error && (
          <div className="d-flex align-items-center justify-content-center h-100">
            <span className="text-body-secondary small">Transcript is empty.</span>
          </div>
        )}

        <div
          ref={containerRef}
          onScroll={handleScroll}
          style={{
            height: '100%',
            overflowY: 'auto',
            padding: '12px 16px',
            fontSize: '0.78rem',
            lineHeight: 1.55,
            fontFamily: 'ui-monospace, "SFMono-Regular", "Cascadia Code", Menlo, monospace',
            ...(TRANSCRIPT_PALETTES[theme] as React.CSSProperties),
            backgroundColor: 'var(--st-bg)',
            color: 'var(--st-fg)',
            borderRadius: 6,
            display: count === 0 ? 'none' : 'block',
          }}
        >
          {truncatedHead && (
            <div style={{ color: 'var(--st-notice)' }} className="mb-2">
              … earlier turns omitted (showing the tail of a large transcript)
            </div>
          )}
          {rows}
        </div>

        {!atBottom && count > 0 && (
          <button
            onClick={scrollToBottom}
            title="Jump to bottom"
            style={{
              position: 'absolute',
              bottom: 12,
              right: 18,
              background: 'rgba(13,110,253,0.85)',
              border: 'none',
              borderRadius: '50%',
              width: 32,
              height: 32,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              cursor: 'pointer',
              color: '#fff',
              boxShadow: '0 2px 6px rgba(0,0,0,0.3)',
            }}
          >
            <CIcon icon={cilArrowBottom} size="sm" />
          </button>
        )}
      </div>
    </>
  );
}

/** The keyframes and markdown tweaks every transcript pane needs. */
export function SessionStyles() {
  return (
    <style>{`
      @keyframes session-pulse {
        0%, 100% { opacity: 1; }
        50%      { opacity: 0.35; }
      }
      .session-md p:last-child { margin-bottom: 0; }
      .session-md pre {
        background: var(--st-md-pre-bg);
        padding: 8px 10px;
        border-radius: 4px;
        overflow-x: auto;
      }
      .session-md code { color: var(--st-md-code); }
    `}</style>
  );
}
