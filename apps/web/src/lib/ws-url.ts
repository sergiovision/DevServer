/**
 * URL of the live-updates WebSocket.
 *
 * The relay is part of the server that served the page, so the page's own host
 * is right by default. `NEXT_PUBLIC_WS_URL` overrides it for a split setup; its
 * shipped value (`ws://localhost:3200/…`) only ever meant "this server", and
 * would point a remote browser at its own machine.
 */
export function resolveWsUrl(configured: string | undefined, page: { protocol: string; host: string }): string {
  if (configured && !/^wss?:\/\/(localhost|127\.0\.0\.1|\[::1\])([:/]|$)/i.test(configured)) {
    return configured;
  }
  return `${page.protocol === 'https:' ? 'wss' : 'ws'}://${page.host}/api/ws`;
}

export function liveUpdatesUrl(): string {
  return resolveWsUrl(process.env.NEXT_PUBLIC_WS_URL, window.location);
}
