/**
 * HTTP adapter for webhook firing: Request in, Response out.
 *
 * Built from a `WebhookStore` so the route file only wires in the Postgres
 * store, while tests drive the very same handler with an in-memory fake.
 * Uses the standard `Response` API, so it does not depend on Next.js.
 */

import { fireWebhook, SIGNATURE_HEADER, type FireOptions, type WebhookStore } from './fire';

export interface WebhookRouteContext {
  params: Promise<{ token: string }>;
}

/** Larger than any event we act on; anyone can post here before authenticating. */
export const MAX_WEBHOOK_BYTES = 5 * 1024 * 1024;

/** The raw body, or null once it exceeds the limit (it is not read further). */
async function readBody(request: Request): Promise<string | null> {
  if (Number(request.headers.get('content-length')) > MAX_WEBHOOK_BYTES) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = request.body?.getReader();
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_WEBHOOK_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function createWebhookHandler(store: WebhookStore, options: FireOptions = {}) {
  return async function handleWebhook(
    request: Request,
    context: WebhookRouteContext,
  ): Promise<Response> {
    const { token } = await context.params;
    // The raw text, not request.json(): the signature covers the exact bytes sent.
    const rawBody = await readBody(request);
    if (rawBody === null) return Response.json({ error: 'Payload too large' }, { status: 413 });

    try {
      const outcome = await fireWebhook(
        store,
        { token, rawBody, signature: request.headers.get(SIGNATURE_HEADER) },
        options,
      );
      if (!outcome.ok) {
        return Response.json({ error: outcome.error }, { status: outcome.status });
      }
      return Response.json({ taskId: outcome.taskId, taskKey: outcome.taskKey }, { status: 201 });
    } catch (err) {
      console.error(`POST /api/webhooks/<token>:`, err);
      return Response.json({ error: 'Internal server error' }, { status: 500 });
    }
  };
}
