/**
 * Cross-site request guard (CSRF and cross-site WebSocket hijacking).
 *
 * The dashboard has no login by default, so "the request reached us" is not
 * proof the operator meant it: any page open in the same browser can POST to
 * `http://localhost:3200/api/tasks` or open its WebSocket. Browsers say where a
 * request comes from (`Origin`, `Sec-Fetch-Site`) and a page cannot forge
 * either header. Callers that are not browsers send neither and are unaffected.
 *
 * Pure: used by the proxy and by `/api/ws-auth`.
 */

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

type HeaderReader = Pick<Headers, 'get'>;

/** `host[:port]` of an origin, or null for an opaque ("null") or broken one. */
function hostOf(origin: string): string | null {
  try {
    return new URL(origin).host || null;
  } catch {
    return null;
  }
}

/** Equal hosts; the loopback names count as one, given the same port. */
function sameHost(a: string, b: string): boolean {
  if (a.toLowerCase() === b.toLowerCase()) return true;
  const [ua, ub] = [new URL(`http://${a}`), new URL(`http://${b}`)];
  return LOOPBACK.has(ua.hostname) && LOOPBACK.has(ub.hostname) && ua.port === ub.port;
}

/** True when a browser sent this request on behalf of another site's page. */
export function isCrossSite(headers: HeaderReader, allowedOrigins = ''): boolean {
  const site = headers.get('sec-fetch-site');
  if (site === 'same-origin') return false;

  const origin = headers.get('origin');
  if (origin === null) return site !== null && site !== 'none';

  const from = hostOf(origin);
  if (from === null) return true;
  // A page cannot set X-Forwarded-Host without a CORS preflight, which fails.
  const own = [headers.get('host'), headers.get('x-forwarded-host')?.split(',')[0].trim()];
  const trusted = allowedOrigins.split(',').map((o) => hostOf(o.trim()));
  try {
    return ![...own, ...trusted].some((host) => host && sameHost(from, host));
  } catch {
    return true; // unparseable Host header
  }
}

/**
 * Whether the proxy must refuse this request. Webhooks and the A2A gateway
 * are meant for other systems and authenticate every request themselves.
 */
export function isForgedRequest(
  method: string,
  pathname: string,
  headers: HeaderReader,
  allowedOrigins = '',
): boolean {
  if (SAFE_METHODS.has(method.toUpperCase()) || !pathname.startsWith('/api/')) return false;
  if (pathname.startsWith('/api/webhooks/')) return false;
  if (pathname === '/api/a2a' || pathname.startsWith('/api/a2a/')) return false;
  return isCrossSite(headers, allowedOrigins);
}

/**
 * A file from `public/` or an app icon, served without signing in. Matched by
 * location and extension: a mere dot is not enough, `/tasks/116.x` is a page
 * (the id is parsed leniently) and must stay behind the admin gate.
 */
export function isStaticAsset(pathname: string): boolean {
  return /^\/(?:[^/]+|snowleopard\/.+)\.(?:png|svg|ico|webp|jpe?g|gif)$/i.test(pathname);
}
