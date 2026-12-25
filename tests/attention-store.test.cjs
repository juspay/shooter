/**
 * Unit tests for src/lib/modules/server/terminal/attention-store.ts
 *
 * Which Shooter terminals are waiting on the user. Pure in-memory state with `now`
 * passed in for determinism. Loads the TS module via tsx/cjs (the $lib/types import
 * is type-only → erased).
 */

'use strict';

require('tsx/cjs');

const path = require('path');
const { clearWaitingForRequest, getWaiting, noteHookData, noteViewerInput } = require(
  path.join(__dirname, '..', 'src', 'lib', 'modules', 'server', 'terminal', 'attention-store.ts')
);

let passed = 0;
let failed = 0;

function runTest(name, fn) {
  try {
    fn();
    console.log(`  PASS  ${name}`);
    passed++;
  } catch (err) {
    console.log(`  FAIL  ${name}`);
    console.log(`        ${err.message}`);
    failed++;
  }
}

function assertEqual(actual, expected, label) {
  if (actual !== expected) {
    throw new Error(
      `${label || 'assertEqual'}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`
    );
  }
}

const HOUR = 60 * 60 * 1000;
const block = (terminalId, category = 'permission', requestId = `req-${terminalId}`) =>
  noteHookData({ category, requestId, terminalId }, 0);

console.log('\nattention-store unit tests\n');

runTest('permission and question mark only their own terminal', () => {
  block('a');
  block('b', 'question');
  assertEqual(getWaiting('a', 1), 'permission');
  assertEqual(getWaiting('b', 1), 'question');
  assertEqual(getWaiting('c', 1), null);
});

runTest('other categories and missing terminalId mark nothing', () => {
  noteHookData({ category: 'idle_input', terminalId: 'd' }, 0);
  noteHookData({ category: 'permission_notification', terminalId: 'd' }, 0);
  noteHookData({ category: 'permission' }, 0);
  assertEqual(getWaiting('d', 1), null);
  assertEqual(getWaiting(undefined, 1), null);
});

for (const eventType of ['session.start', 'session.end', 'session.idle', 'user.prompt']) {
  runTest(`${eventType} clears the state`, () => {
    block('e');
    noteHookData({ eventType, terminalId: 'e' }, 1);
    assertEqual(getWaiting('e', 2), null);
  });
}

runTest('only the blocked tool finishing clears it', () => {
  for (const eventType of ['tool.after', 'error']) {
    noteHookData({ category: 'permission', terminalId: 'f', toolName: 'Bash' }, 0);
    noteHookData({ eventType: 'tool.before', terminalId: 'f', tool: 'Bash' }, 1);
    noteHookData({ eventType, terminalId: 'f', tool: 'Read' }, 1);
    assertEqual(getWaiting('f', 2), 'permission', `${eventType} of another tool`);
    noteHookData({ eventType, terminalId: 'f', tool: 'Bash' }, 3);
    assertEqual(getWaiting('f', 4), null, `${eventType} of the blocked tool`);
  }
});

runTest('a viewer answering the dialog clears it, other input does not', () => {
  for (const input of ['\r', '\x1b', '\x1b[27u', '\x03', '2', 'text\x1b[201~\r']) {
    block('k');
    noteViewerInput('k', input);
    assertEqual(getWaiting('k', 1), null, JSON.stringify(input));
  }
  for (const input of ['a', '0', '12', '\x1b[A', '\x1b[I', '\x1b[1;1R']) {
    block('k');
    noteViewerInput('k', input);
    assertEqual(getWaiting('k', 1), 'permission', JSON.stringify(input));
  }
});

runTest('a decision clears only the terminal holding that request', () => {
  block('g');
  block('h');
  clearWaitingForRequest('req-g');
  assertEqual(getWaiting('g', 1), null);
  assertEqual(getWaiting('h', 1), 'permission');
});

runTest('expires after an hour', () => {
  block('i');
  assertEqual(getWaiting('i', HOUR - 1), 'permission');
  assertEqual(getWaiting('i', HOUR), null);
});

console.log(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed ? 1 : 0);
