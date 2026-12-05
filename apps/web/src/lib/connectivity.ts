/**
 * Connectivity state machine for the dashboard's top banner.
 *
 * Why it exists: when the browser drops off the network, the Next.js server
 * stops, or the worker dies, every panel used to fail on its own and the
 * operator got a burst of "Network error" / "Bad gateway (502)" toasts with no
 * single explanation. This module decides, from a stream of inputs, which
 * state the dashboard is in, so one banner can explain it once and the
 * per-request toasts it already explains can be suppressed.
 *
 * States: `online` | `offline` (the browser says so) | `server-down` (the
 * dashboard server did not answer, or answered the probe with an error) |
 * `database-down` (the server answered; its database did not) |
 * `worker-down` (the server answered; the worker did not) | `no-internet`
 * (the browser reports no network, yet the — usually loopback — dashboard
 * still answers: agents cannot reach model providers or git hosts).
 *
 * Invariants:
 * - `next()` is pure: same machine state + input → same result.
 * - `restored` is true exactly once per outage: on the transition from any
 *   non-online status back to `online`. Consecutive healthy probes while
 *   already online never re-fire it.
 * - Debounce (documented choice): leaving `online` because of a *probe*
 *   failure needs `FAILURE_THRESHOLD` (2) consecutive failures, so a single
 *   slow request or a server restart that completes within one poll does not
 *   flash a banner. A browser `offline` event is authoritative and applies
 *   immediately. Once degraded, a different failure kind switches status
 *   immediately (e.g. worker-down → server-down) — the operator is already
 *   looking at the banner and deserves the accurate reason.
 * - Worst tier first: a dead database outranks a dead worker (nothing loads
 *   without it), and `no-internet` is reported only when everything the
 *   dashboard depends on answers.
 * - While degraded the probe backs off — 3 s, 6 s, 12 s, then every 15 s —
 *   so a long outage does not hammer a struggling server from every tab.
 * - After the browser reports `online` again the status stays `offline`
 *   until a probe confirms the server is reachable; "the network is back"
 *   does not prove DevServer is.
 *
 * The module-level store at the bottom is the bridge between the banner
 * (which writes the current status) and `NotificationProvider` (which reads it
 * when deciding whether to toast). It is a plain variable, not React state,
 * because the fetch interceptor reads it outside the render cycle.
 */

export type ConnectivityStatus =
  | 'online'
  | 'offline'
  | 'server-down'
  | 'database-down'
  | 'worker-down'
  | 'no-internet';

/** Everything the machine reacts to. */
export type ConnectivityInput =
  | { kind: 'browser-offline' }
  | { kind: 'browser-online' }
  /**
   * The probe answered 2xx with its body: the server is up by definition.
   * `db` is absent when the route did not say; `browserOnline` is
   * `navigator.onLine` when the answer arrived (absent = online).
   */
  | { kind: 'probe-answered'; worker: boolean; db?: boolean; browserOnline?: boolean }
  /** The probe request itself rejected (refused, DNS, timeout, offline). */
  | { kind: 'probe-threw' }
  /** The probe got an HTTP answer that was not 2xx (e.g. a proxy's 502). */
  | { kind: 'probe-not-ok'; httpStatus: number };

export interface ConnectivityMachineState {
  status: ConnectivityStatus;
  /** Consecutive probe failures seen while still `online` (debounce). */
  failureStreak: number;
  /** Last thing the browser told us via `navigator.onLine` / events. */
  browserOnline: boolean;
}

export interface ConnectivityTransition {
  state: ConnectivityMachineState;
  /** True exactly on the non-online → online transition. */
  restored: boolean;
}

/** Consecutive probe failures needed before leaving `online`. */
export const FAILURE_THRESHOLD = 2;

/** Poll the probe this often while everything is healthy. */
export const HEALTHY_POLL_MS = 10_000;
/** Poll faster while degraded (or a failure is unconfirmed) to notice recovery sooner. */
export const DEGRADED_POLL_MS = 3_000;
/** Ceiling of the back-off while degraded. */
export const MAX_RETRY_MS = 15_000;

/** The probe route; the fetch interceptor never toasts for it. */
export const CONNECTIVITY_PROBE_URL = '/api/health/connectivity';

export function initialConnectivityState(browserOnline = true): ConnectivityMachineState {
  return {
    status: browserOnline ? 'online' : 'offline',
    failureStreak: 0,
    browserOnline,
  };
}

function failureStatus(input: ConnectivityInput): ConnectivityStatus | null {
  switch (input.kind) {
    case 'probe-threw':
    case 'probe-not-ok':
      return 'server-down';
    case 'probe-answered':
      if (input.db === false) return 'database-down';
      if (!input.worker) return 'worker-down';
      return input.browserOnline === false ? 'no-internet' : null;
    default:
      return null;
  }
}

/** Advance the machine by one input. Pure. */
export function next(
  current: ConnectivityMachineState,
  input: ConnectivityInput,
): ConnectivityTransition {
  if (input.kind === 'browser-offline') {
    return {
      state: { status: 'offline', failureStreak: 0, browserOnline: false },
      restored: false,
    };
  }

  if (input.kind === 'browser-online') {
    // Remember it, but wait for a probe before claiming DevServer is back.
    return { state: { ...current, browserOnline: true }, restored: false };
  }

  if (input.kind === 'probe-threw' && !current.browserOnline) {
    // The request failed because the browser is offline; that is already
    // what the banner says.
    return {
      state: { status: 'offline', failureStreak: 0, browserOnline: false },
      restored: false,
    };
  }

  const failed = failureStatus(input);
  if (failed === null) {
    // A 2xx probe with a healthy worker: fully online.
    return {
      state: { status: 'online', failureStreak: 0, browserOnline: true },
      restored: current.status !== 'online',
    };
  }

  // A probe that answered proves the dashboard is reachable; the browser's
  // own flag says whether anything beyond it is.
  const browserOnline =
    input.kind === 'probe-answered' ? input.browserOnline !== false : current.browserOnline;

  if (current.status === 'online') {
    const failureStreak = current.failureStreak + 1;
    if (failureStreak < FAILURE_THRESHOLD) {
      return { state: { status: 'online', failureStreak, browserOnline }, restored: false };
    }
    return { state: { status: failed, failureStreak, browserOnline }, restored: false };
  }

  return {
    state: { status: failed, failureStreak: current.failureStreak + 1, browserOnline },
    restored: false,
  };
}

/** Back-off while degraded: `DEGRADED_POLL_MS` doubled per retry, capped at `MAX_RETRY_MS`. */
export function retryDelayMs(attempt: number): number {
  const n = Math.max(0, Math.floor(attempt));
  return Math.min(MAX_RETRY_MS, DEGRADED_POLL_MS * 2 ** Math.min(n, 4));
}

/**
 * How long to wait before the next probe. Fast while a failure awaits
 * confirmation, so the banner appears within a few seconds of reality; while
 * degraded, backing off with every further failed probe.
 */
export function pollIntervalMs(state: ConnectivityMachineState): number {
  if (state.status === 'online') return state.failureStreak === 0 ? HEALTHY_POLL_MS : DEGRADED_POLL_MS;
  return retryDelayMs(state.failureStreak - FAILURE_THRESHOLD);
}

/** The banner's colour for a status. */
export function statusSeverity(status: ConnectivityStatus): 'ok' | 'warning' | 'danger' {
  if (status === 'online') return 'ok';
  if (status === 'worker-down' || status === 'no-internet') return 'warning';
  return 'danger';
}

export interface BannerCopy {
  title: string;
  body: string;
}

/** What the banner says: which tier broke and what that means; null for `online`. */
export function bannerCopy(status: ConnectivityStatus): BannerCopy | null {
  switch (status) {
    case 'offline':
      return {
        title: "You're offline",
        body: 'This device has lost its network connection. The page stays as it was, but nothing can load or be saved until you are back online.',
      };
    case 'server-down':
      return {
        title: 'Dashboard server unreachable',
        body: 'The DevServer dashboard server is not responding. What you see may be out of date, and actions will fail until it is back.',
      };
    case 'database-down':
      return {
        title: 'Database unavailable',
        body: 'The dashboard cannot reach its database. Lists and task details cannot load or save until it is back.',
      };
    case 'worker-down':
      return {
        title: 'Worker offline',
        body: 'The DevServer worker is not responding. Tasks will not start and live logs are paused; queued work resumes when it is back.',
      };
    case 'no-internet':
      return {
        title: 'No internet connection',
        body: 'The dashboard is still reachable, but agents cannot reach model providers or git hosts until the connection returns.',
      };
    default:
      return null;
  }
}

/** `42s`, `3m 5s`, `2h 7m` — how long an outage has lasted. */
export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

/** Whole seconds until the next probe (never negative); null when none is scheduled. */
export function secondsUntil(nextAt: number | null, now: number): number | null {
  return nextAt === null ? null : Math.max(0, Math.ceil((nextAt - now) / 1000));
}

/** Window event asking the banner to probe now (a request just failed at the network). */
export const CONNECTIVITY_PROBE_EVENT = 'devserver:connectivity-probe';

/** Ask the banner to probe now. A no-op outside the browser. */
export function requestConnectivityProbe(): void {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(CONNECTIVITY_PROBE_EVENT));
}

export interface FailedRequest {
  /** HTTP status; 0 (or anything) when `isNetworkError` is true. */
  status: number;
  /** The fetch itself rejected: no HTTP answer at all. */
  isNetworkError: boolean;
}

/**
 * Should the per-request error toast be dropped because the banner already
 * explains it?
 *
 * - `online`: never suppress — the banner is silent, so the toast is the
 *   only signal.
 * - Any degraded status explains network failures (the request could not
 *   reach the server, or the server is gone).
 * - `worker-down` explains 502 (`proxyWorker`'s "Worker unreachable").
 * - `database-down` explains 503 ("Database unavailable").
 * - `no-internet` explains nothing else: the dashboard answers, so its HTTP
 *   errors are real ones.
 * - `offline` / `server-down` explain the gateway family 502/503/504 that a
 *   reverse proxy answers while the server is away.
 *
 * A 503 carrying a DB diagnostic is not routed here at all — the provider
 * shows that sticky toast unconditionally, because it carries the hint.
 */
export function shouldSuppressToast(status: ConnectivityStatus, failure: FailedRequest): boolean {
  if (status === 'online') return false;
  if (failure.isNetworkError) return true;
  if (status === 'worker-down') return failure.status === 502;
  if (status === 'database-down') return failure.status === 503;
  if (status === 'no-internet') return false;
  return failure.status === 502 || failure.status === 503 || failure.status === 504;
}

/** True for the probe URL in any form the interceptor may see. */
export function isConnectivityProbeUrl(url: string): boolean {
  try {
    return new URL(url, 'http://local.invalid').pathname === CONNECTIVITY_PROBE_URL;
  } catch {
    return false;
  }
}

// ─── Shared current-status store ────────────────────────────────────────────

type StatusListener = (status: ConnectivityStatus) => void;

let currentStatus: ConnectivityStatus = 'online';
const statusListeners = new Set<StatusListener>();

/** The status the banner last published; `online` until it mounts. */
export function getConnectivityStatus(): ConnectivityStatus {
  return currentStatus;
}

/** Called by the banner; notifies subscribers only on change. */
export function setConnectivityStatus(status: ConnectivityStatus): void {
  if (status === currentStatus) return;
  currentStatus = status;
  for (const listener of [...statusListeners]) {
    try {
      listener(status);
    } catch {
      // A subscriber's failure must not stop the others from updating.
    }
  }
}

/** Subscribe to status changes; returns the unsubscribe function. */
export function subscribeConnectivityStatus(listener: StatusListener): () => void {
  statusListeners.add(listener);
  return () => {
    statusListeners.delete(listener);
  };
}
