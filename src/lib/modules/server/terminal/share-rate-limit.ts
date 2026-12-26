// Brute-force limits for the public share-password exchange. Pure: the caller
// supplies the addresses, headers and clock.

import type { RateLimitAddressInput, ShareRateLimiter } from '$lib/types';

const WINDOW_MS = 60_000;
export const MAX_ATTEMPTS_PER_ADDRESS = 10;
export const MAX_FAILURES_PER_TERMINAL = 50;

const LOOPBACK_PEERS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

export function createShareRateLimiter(now: () => number = Date.now): ShareRateLimiter {
  /** "ip:terminalId" -> attempt timestamps (epoch ms). */
  const attempts = new Map<string, number[]>();
  /** terminalId -> failed-password timestamps (epoch ms). */
  const failures = new Map<string, number[]>();

  function recent(log: Map<string, number[]>, key: string): number[] {
    const cutoff = now() - WINDOW_MS;
    const kept = (log.get(key) ?? []).filter((t) => t > cutoff);
    if (kept.length === 0) {
      log.delete(key);
    } else {
      log.set(key, kept);
    }
    return kept;
  }

  function record(log: Map<string, number[]>, key: string): void {
    log.set(key, [...recent(log, key), now()]);
  }

  return {
    allowAttempt(address: string, terminalId: string): boolean {
      const key = `${address}:${terminalId}`;
      if (recent(attempts, key).length >= MAX_ATTEMPTS_PER_ADDRESS) {
        return false;
      }
      record(attempts, key);
      return true;
    },
    isTerminalLocked(terminalId: string): boolean {
      return recent(failures, terminalId).length >= MAX_FAILURES_PER_TERMINAL;
    },
    recordFailure(terminalId: string): void {
      record(failures, terminalId);
    },
    sweep(): void {
      for (const log of [attempts, failures]) {
        for (const key of log.keys()) {
          recent(log, key);
        }
      }
    },
  };
}

/**
 * Forwarded headers are client-controlled unless the connection comes from this
 * machine (the local cloudflared tunnel). Docker's bridge peer is not loopback,
 * so it is deliberately not trusted: a LAN client on a published port arrives
 * from the same bridge range.
 */
export function resolveRateLimitAddress({
  clientAddress,
  headers,
  socketPeer,
}: RateLimitAddressInput): string {
  if (socketPeer && LOOPBACK_PEERS.has(socketPeer)) {
    const forwarded =
      headers.get('cf-connecting-ip')?.trim() ||
      headers.get('x-forwarded-for')?.split(',')[0].trim();
    if (forwarded) {
      return forwarded;
    }
  }
  return clientAddress || socketPeer || 'unknown';
}
