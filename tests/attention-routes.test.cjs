/**
 * Calls the real /api/notify, /api/response and /api/terminals handlers and the terminal
 * WebSocket handler. HOME and SHOOTER_HOME are a fresh temp directory, the SvelteKit env
 * holds only a test key (so no push channel is configured) and the PTY manager is a fake.
 */

'use strict';

const fs = require('fs');
const Module = require('module');
const os = require('os');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'shooter-attention-'));
process.env.HOME = TMP;
process.env.SHOOTER_HOME = path.join(TMP, '.shooter');

// Stand in for the SvelteKit modules the routes import.
const SRC = path.join(__dirname, '..', 'src');
const ENV_STUB = path.join(TMP, 'env.cjs');
fs.writeFileSync(ENV_STUB, "exports.env = { API_KEY: 'test-key' };\n");
const KIT_STUB = path.join(TMP, 'kit.cjs');
fs.writeFileSync(KIT_STUB, 'exports.json = (body, init) => Response.json(body, init);\n');
const STUBS = { '$env/dynamic/private': ENV_STUB, '@sveltejs/kit': KIT_STUB };
const resolveFilename = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  if (STUBS[request]) {
    return STUBS[request];
  }
  const mapped = request.startsWith('$lib/')
    ? path.join(SRC, 'lib', request.slice('$lib/'.length).replace(/\.js$/, ''))
    : request;
  return resolveFilename.call(this, mapped, ...rest);
};

require('tsx/cjs');

const TERMINAL_ID = 'term_route';
const terminal = {
  args: [],
  clients: new Set(),
  command: 'bash',
  createdAt: new Date(0),
  cwd: TMP,
  id: TERMINAL_ID,
  pid: 1,
  pty: { kill() {}, write() {} },
  scrollback: '',
  status: 'running',
};
globalThis.__shooter_pty_manager = { list: () => [terminal] };

const route = (name) => require(path.join(SRC, 'routes', 'api', name, '+server.ts'));

let passed = 0;
let failed = 0;

async function runTest(name, fn) {
  try {
    await fn();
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
    throw new Error(`${label}: expected ${expected}, got ${actual}`);
  }
}

function request(body) {
  return new Request('http://localhost/', {
    body: body && JSON.stringify(body),
    headers: { Authorization: 'Bearer test-key', 'Content-Type': 'application/json' },
    method: body ? 'POST' : 'GET',
  });
}

async function main() {
  console.log('\nattention route wiring tests\n');

  const notify = route('notify');
  const response = route('response');
  const terminals = route('terminals');

  const waiting = async () => {
    const res = await terminals.GET({ request: request() });
    return (await res.json()).terminals[0].waiting;
  };
  // skipPush registers the pending request without any push attempt.
  const block = async (requestId, responseKind, title = 'Permission') => {
    const res = await notify.POST({
      request: request({
        data: { category: 'permission', requestId, terminalId: TERMINAL_ID, toolName: 'Bash' },
        message: 'm',
        responseKind,
        skipPush: true,
        title,
        waitForResponse: true,
      }),
    });
    return res.status;
  };
  const decide = async (requestId) => {
    const res = await response.POST({ request: request({ decision: 'allow', requestId }) });
    assertEqual(res.status, 200, 'decision status');
  };

  await runTest('a rejected notify marks nothing', async () => {
    assertEqual(await block('bad', 'hook', ''), 400, 'status');
    assertEqual(await waiting(), null, 'waiting');
  });

  await runTest('notify marks the terminal and the list reports it', async () => {
    assertEqual(await block('hook1', 'hook'), 200, 'status');
    assertEqual(await waiting(), 'permission', 'waiting');
  });

  const poll = async (requestId) => {
    const res = await response.GET({
      request: request(),
      url: new URL(`http://localhost/?requestId=${requestId}`),
    });
    return (await res.json()).status;
  };

  await runTest('a decision nobody polls for keeps it', async () => {
    await decide('hook1');
    assertEqual(await waiting(), 'permission', 'waiting');
  });

  await runTest('the hook reading the decision clears it', async () => {
    assertEqual(await poll('hook1'), 'decided', 'poll status');
    assertEqual(await waiting(), null, 'waiting');
  });

  await runTest("an 'info' decision keeps it", async () => {
    await block('info1', 'info');
    await decide('info1');
    assertEqual(await waiting(), 'permission', 'waiting');
  });

  await runTest('Enter from a viewer on the terminal socket clears it', async () => {
    const { handleTerminalConnection, setPtyManager } = require(
      path.join(SRC, 'lib', 'modules', 'server', 'ws', 'terminal-handler.ts')
    );
    setPtyManager({ attach: () => true, detach: () => true, getTerminal: () => terminal });
    const handlers = {};
    const ws = { close() {}, on: (event, fn) => (handlers[event] = fn), readyState: 1, send() {} };
    handleTerminalConnection(ws, TERMINAL_ID, null);
    await block('hook2', 'hook');
    handlers.message(Buffer.from(JSON.stringify({ data: '\r', type: 'input' })));
    assertEqual(await waiting(), null, 'waiting');
  });

  fs.rmSync(TMP, { force: true, recursive: true });
  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
}

main();
