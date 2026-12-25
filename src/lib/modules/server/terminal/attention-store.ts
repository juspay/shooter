import type { ClientWaitingKind, TerminalAttention } from '$lib/types';

// A local permission dialog stays open with no further hook event, so this must
// outlast a long absence. It only bounds a state whose clearing event never came.
const WAITING_TTL_MS = 60 * 60 * 1000;

// Events that mean no dialog can still be open in the terminal.
const CLEAR_ALL_EVENTS = new Set(['session.end', 'session.idle', 'session.start', 'user.prompt']);
// Keys that answer or dismiss a dialog: Esc (plain and kitty protocol), Ctrl+C, a choice digit.
const DIALOG_KEYS = new Set(['\x03', '\x1b', '\x1b[27u']);

// server.ts (tsx) and SvelteKit's build handler load this module separately.
const GLOBAL_KEY = '__shooter_attention';
const waiting: Map<string, TerminalAttention> =
  ((globalThis as Record<string, unknown>)[GLOBAL_KEY] as Map<string, TerminalAttention>) ||
  new Map<string, TerminalAttention>();
(globalThis as Record<string, unknown>)[GLOBAL_KEY] = waiting;

/** A phone decision reaches the server before the agent emits any new event. */
export function clearWaitingForRequest(requestId: string): void {
  for (const [terminalId, entry] of waiting) {
    if (entry.requestId === requestId) {
      waiting.delete(terminalId);
    }
  }
}

export function getWaiting(terminalId: string, now: number = Date.now()): ClientWaitingKind | null {
  const entry = waiting.get(terminalId);
  if (!entry || entry.expiresAt <= now) {
    waiting.delete(terminalId);
    return null;
  }
  return entry.kind;
}

/** Update a terminal's waiting state from the `data` of a hook POST to /api/notify. */
export function noteHookData(data: Record<string, unknown>, now: number = Date.now()): void {
  const { category, eventType, requestId, terminalId, tool, toolName } = data;
  if (typeof terminalId !== 'string' || !terminalId) {
    return;
  }
  if (category === 'permission' || category === 'question') {
    // Exited terminals are never read again, so expired entries are dropped here.
    for (const [id, entry] of waiting) {
      if (entry.expiresAt <= now) {
        waiting.delete(id);
      }
    }
    waiting.set(terminalId, {
      expiresAt: now + WAITING_TTL_MS,
      kind: category,
      requestId: typeof requestId === 'string' ? requestId : null,
      toolName: typeof toolName === 'string' && toolName ? toolName : null,
    });
    return;
  }
  if (typeof eventType !== 'string') {
    return;
  }
  // Tools run in parallel, so only the blocked tool finishing shows the dialog was answered.
  // tool.before is ignored for the same reason.
  const blockedTool = waiting.get(terminalId)?.toolName;
  const blockedToolFinished =
    (eventType === 'tool.after' || eventType === 'error') && (!blockedTool || blockedTool === tool);
  if (blockedToolFinished || CLEAR_ALL_EVENTS.has(eventType)) {
    waiting.delete(terminalId);
  }
}

/**
 * Answering in the terminal itself sends no hook event until the tool finishes, so a viewer's
 * keystroke that can answer a dialog clears the state.
 */
export function noteViewerInput(terminalId: string, input: string): void {
  if (DIALOG_KEYS.has(input) || input.endsWith('\r') || /^[1-9]$/.test(input)) {
    waiting.delete(terminalId);
  }
}
