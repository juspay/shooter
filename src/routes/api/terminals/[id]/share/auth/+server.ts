// POST /api/terminals/[id]/share/auth — exchange the share password for a
// guest session token. Public endpoint; brute-force-limited per IP+terminal,
// with a looser cap on failures per terminal across all addresses.

import type { ShareAuthRequest } from '$lib/types';

import {
  createShareRateLimiter,
  resolveRateLimitAddress,
} from '$lib/modules/server/terminal/share-rate-limit';
import { shareStore, verifyPassword } from '$lib/modules/server/terminal/share-store';
import { json } from '@sveltejs/kit';

import type { RequestHandler } from './$types';

const limiter = createShareRateLimiter();

// Cleanup stale rate limit entries every 5 minutes
setInterval(() => {
  limiter.sweep();
}, 300_000).unref();

function tooManyAttempts(): Response {
  return json({ error: 'Too many attempts. Try again in a minute.' }, { status: 429 });
}

export const POST: RequestHandler = async (event) => {
  const { params, request } = event;

  const share = shareStore.getShare(params.id);
  if (!share) {
    return json({ error: 'Not shared' }, { status: 404 });
  }

  let clientAddress: string | undefined;
  try {
    clientAddress = event.getClientAddress();
  } catch {
    // Thrown when ADDRESS_HEADER is configured but the request lacks it.
  }
  // getClientAddress() can be header-derived (ADDRESS_HEADER), so loopback trust
  // is decided on the socket. `vite dev` has no platform, and no such override.
  const ip = resolveRateLimitAddress({
    clientAddress,
    headers: request.headers,
    socketPeer: event.platform ? event.platform.req.socket.remoteAddress : clientAddress,
  });

  if (!limiter.allowAttempt(ip, params.id)) {
    return tooManyAttempts();
  }

  let body: ShareAuthRequest;
  try {
    body = (await request.json()) as ShareAuthRequest;
  } catch {
    return json({ error: 'Invalid JSON' }, { status: 400 });
  }
  // No await between this check and recordFailure, so concurrent requests
  // cannot all slip under the cap.
  if (limiter.isTerminalLocked(params.id)) {
    return tooManyAttempts();
  }
  if (typeof body.password !== 'string' || !verifyPassword(body.password, share.passwordHash)) {
    limiter.recordFailure(params.id);
    return json({ error: 'Invalid password' }, { status: 401 });
  }

  const { expiresAt, token } = shareStore.createSession(params.id);
  return json({ expiresAt, mode: share.mode, token });
};
