'use client';

/**
 * Sticky strip that explains, once, why the dashboard is not working.
 *
 * Why it exists: without it an outage showed up as a stream of unrelated
 * error toasts from every panel. This component is the thin shell around the
 * pure state machine in `@/lib/connectivity`:
 *
 * - polls `GET /api/health/connectivity` (10 s while healthy; 3 s while a
 *   failure awaits confirmation, then backing off to 15 s while degraded;
 *   paused while the tab is hidden, probed immediately when it becomes visible
 *   again, when the browser goes on/offline, and — throttled — when a request
 *   asks for it via `requestConnectivityProbe()`);
 * - names the tier that broke — this device's network, the dashboard server,
 *   its database or the worker — with a retry countdown, the outage clock and
 *   a "Retry now" button;
 * - publishes the status to the shared store, which `NotificationProvider`
 *   reads to suppress the toasts this strip already explains, and mirrors it
 *   on `<html data-connectivity>` so live indicators can stop pulsing;
 * - on the restored transition flashes "Connection restored", calls
 *   `emitConnectivityRestored()` so every `useResource` panel reloads, and
 *   refreshes server components.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { CSpinner } from '@coreui/react-pro';
import CIcon from '@coreui/icons-react';
import { cilCheckCircle, cilLan, cilReload, cilStorage, cilWarning, cilWifiSignalOff } from '@coreui/icons';
import {
  CONNECTIVITY_PROBE_EVENT,
  CONNECTIVITY_PROBE_URL,
  bannerCopy,
  formatDuration,
  initialConnectivityState,
  next,
  pollIntervalMs,
  secondsUntil,
  setConnectivityStatus,
  statusSeverity,
  type ConnectivityInput,
  type ConnectivityMachineState,
  type ConnectivityStatus,
} from '@/lib/connectivity';
import { emitConnectivityRestored } from '@/lib/connectivity-events';

const PROBE_TIMEOUT_MS = 5000;
const RESTORED_FLASH_MS = 4000;
/** A burst of failing requests asks for one probe, not one each. */
const PROBE_THROTTLE_MS = 3000;

const STATUS_ICON: Record<Exclude<ConnectivityStatus, 'online'>, string[]> = {
  offline: cilWifiSignalOff,
  'server-down': cilLan,
  'database-down': cilStorage,
  'worker-down': cilWarning,
  'no-internet': cilWifiSignalOff,
};

async function probe(): Promise<ConnectivityInput> {
  try {
    const res = await fetch(CONNECTIVITY_PROBE_URL, {
      cache: 'no-store',
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    if (!res.ok) return { kind: 'probe-not-ok', httpStatus: res.status };
    const body: unknown = await res.json().catch(() => null);
    if (!body || typeof body !== 'object') return { kind: 'probe-not-ok', httpStatus: res.status };
    const { worker, db } = body as { worker?: unknown; db?: unknown };
    return {
      kind: 'probe-answered',
      worker: worker === true,
      ...(typeof db === 'boolean' ? { db } : {}),
      browserOnline: navigator.onLine,
    };
  } catch {
    return { kind: 'probe-threw' };
  }
}

export function ConnectivityBanner() {
  const router = useRouter();
  // Read through a ref so a new router object never re-runs the lifecycle
  // effect (which would reset the machine and probe again).
  const routerRef = useRef(router);
  routerRef.current = router;
  const machine = useRef<ConnectivityMachineState>(initialConnectivityState());
  const [status, setStatus] = useState<ConnectivityStatus>('online');
  const [showRestored, setShowRestored] = useState(false);
  const [checking, setChecking] = useState(false);
  const [nextAt, setNextAt] = useState<number | null>(null);
  const [downSince, setDownSince] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const pollTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const flashTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const probing = useRef(false);
  const lastProbeAt = useRef(0);
  const mounted = useRef(true);

  const apply = useCallback(
    (input: ConnectivityInput) => {
      const was = machine.current.status;
      const { state, restored } = next(machine.current, input);
      machine.current = state;
      setStatus(state.status);
      setConnectivityStatus(state.status);
      if (was === 'online' && state.status !== 'online') setDownSince(Date.now());
      if (restored) {
        setDownSince(null);
        setShowRestored(true);
        clearTimeout(flashTimer.current);
        flashTimer.current = setTimeout(() => setShowRestored(false), RESTORED_FLASH_MS);
        emitConnectivityRestored();
        routerRef.current.refresh();
      } else if (state.status !== 'online') {
        setShowRestored(false);
      }
    },
    [],
  );

  const probeNow = useCallback(async () => {
    clearTimeout(pollTimer.current);
    if (probing.current) return;
    if (typeof document !== 'undefined' && document.hidden) return; // resumed by visibilitychange
    probing.current = true;
    setChecking(true);
    try {
      const input = await probe();
      if (mounted.current) apply(input);
    } finally {
      probing.current = false;
      lastProbeAt.current = Date.now();
      if (mounted.current) setChecking(false);
    }
    if (!mounted.current) return;
    const delay = pollIntervalMs(machine.current);
    setNextAt(Date.now() + delay);
    pollTimer.current = setTimeout(() => void probeNow(), delay);
  }, [apply]);

  useEffect(() => {
    mounted.current = true;
    machine.current = initialConnectivityState(navigator.onLine);
    setStatus(machine.current.status);
    setConnectivityStatus(machine.current.status);

    const handleOffline = () => apply({ kind: 'browser-offline' });
    const handleOnline = () => {
      apply({ kind: 'browser-online' });
      void probeNow();
    };
    const handleVisibility = () => {
      if (!document.hidden) void probeNow();
    };
    const handleProbeRequest = () => {
      if (Date.now() - lastProbeAt.current < PROBE_THROTTLE_MS) return;
      void probeNow();
    };

    window.addEventListener('offline', handleOffline);
    window.addEventListener('online', handleOnline);
    window.addEventListener(CONNECTIVITY_PROBE_EVENT, handleProbeRequest);
    document.addEventListener('visibilitychange', handleVisibility);
    void probeNow();

    return () => {
      mounted.current = false;
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener('online', handleOnline);
      window.removeEventListener(CONNECTIVITY_PROBE_EVENT, handleProbeRequest);
      document.removeEventListener('visibilitychange', handleVisibility);
      clearTimeout(pollTimer.current);
      clearTimeout(flashTimer.current);
      setConnectivityStatus('online');
      delete document.documentElement.dataset.connectivity;
    };
  }, [apply, probeNow]);

  useEffect(() => {
    document.documentElement.dataset.connectivity = status;
  }, [status]);

  // The countdown and outage clock tick only while something is down.
  useEffect(() => {
    if (status === 'online') return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [status]);

  const copy = bannerCopy(status);

  if (!copy) {
    return (
      <div className="connectivity-live-region" aria-live="polite" role="status">
        {showRestored && (
          <div className="connectivity-banner connectivity-banner--ok">
            <CIcon icon={cilCheckCircle} className="connectivity-banner__icon" aria-hidden="true" />
            <div className="connectivity-banner__text">
              <strong>Connection restored</strong>
              <span>Everything is back online. The page has been refreshed.</span>
            </div>
          </div>
        )}
      </div>
    );
  }

  const severity = statusSeverity(status);
  const secondsLeft = secondsUntil(nextAt, now);

  return (
    <div className="connectivity-live-region" aria-live="assertive" role="alert">
      <div className={`connectivity-banner connectivity-banner--${severity}`}>
        <CIcon
          icon={STATUS_ICON[status as Exclude<ConnectivityStatus, 'online'>]}
          className="connectivity-banner__icon"
          aria-hidden="true"
        />
        <div className="connectivity-banner__text">
          <strong>{copy.title}</strong>
          <span>{copy.body}</span>
        </div>
        <div className="connectivity-banner__actions">
          <span className="connectivity-banner__meta" aria-live="off">
            {checking ? 'Reconnecting…' : secondsLeft !== null ? `Retrying in ${secondsLeft}s` : null}
            {downSince && (
              <span className="d-none d-md-inline">
                {' · '}down for {formatDuration(now - downSince)}
              </span>
            )}
          </span>
          <button
            type="button"
            className="btn btn-sm connectivity-banner__btn"
            onClick={() => void probeNow()}
            disabled={checking}
          >
            {checking ? <CSpinner size="sm" aria-hidden="true" /> : <CIcon icon={cilReload} aria-hidden="true" />}
            <span className="ms-1">Retry now</span>
          </button>
        </div>
      </div>
    </div>
  );
}
