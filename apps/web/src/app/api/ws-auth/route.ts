import { NextRequest } from 'next/server';
import { isCrossSite } from '@/lib/request-guard';

/**
 * GET /api/ws-auth → 204 when the caller may open the `/api/ws` WebSocket.
 *
 * `server.ts` upgrades `/api/ws` before Next.js sees it, so it replays the
 * handshake headers here first: the proxy applies the admin gate as for
 * any other route, and this handler refuses pages of other sites (a WebSocket
 * handshake is a GET, and CORS does not apply to it).
 */
export async function GET(request: NextRequest) {
  if (isCrossSite(request.headers, process.env.DEVSERVER_ALLOWED_ORIGINS)) {
    console.warn(`[security] blocked cross-site WebSocket (origin=${request.headers.get('origin')})`);
    return new Response(null, { status: 403 });
  }
  return new Response(null, { status: 204 });
}
