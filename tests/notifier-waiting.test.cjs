/**
 * Runs the real hook (.claude/hooks/notifier.cjs) against a local stub server and
 * checks what it POSTs while a viewer is foregrounded. HOME and cwd are a fresh
 * temp directory, so the hook reads nothing from this machine.
 */

'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const NOTIFIER = path.join(__dirname, '..', '.claude', 'hooks', 'notifier.cjs');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'shooter-notifier-'));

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

function assert(condition, label) {
  if (!condition) {
    throw new Error(label || 'assertion failed');
  }
}

/** Run one hook event and return the bodies it sent to /api/notify, plus its stdout. */
async function runHook(hook, stdin, decision) {
  const posts = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      if (req.url === '/api/ws-status') {
        res.end(JSON.stringify({ viewerPresent: true }));
      } else if (req.url === '/api/notify') {
        posts.push(JSON.parse(raw));
        res.end(JSON.stringify({ success: true }));
      } else if (decision && req.url.startsWith('/api/response')) {
        res.end(JSON.stringify({ decision, status: 'decided' }));
      } else {
        // The hook stops polling for a decision on 404.
        res.statusCode = 404;
        res.end('{}');
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  let stdout = '';

  try {
    const child = spawn(process.execPath, [NOTIFIER, hook], {
      cwd: TMP,
      env: {
        API_KEY: 'test-key',
        HOME: TMP,
        PATH: process.env.PATH,
        SHOOTER_LOCAL_PORT: String(server.address().port),
        SHOOTER_TERMINAL_ID: 'term_test',
        SHOOTER_USE_LOCAL: 'true',
      },
      stdio: ['pipe', 'pipe', 'ignore'],
      timeout: 60_000,
    });
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stdin.end(JSON.stringify(stdin));
    await new Promise((resolve) => child.on('close', resolve));
    // Fire-and-forget POSTs can still be in flight when the hook exits.
    await new Promise((resolve) => setTimeout(resolve, 200));
  } finally {
    server.close();
  }
  return Object.assign(posts, { stdout });
}

async function main() {
  console.log('\nnotifier waiting-state payload tests\n');

  await runTest(
    'a permission request is pushed even with a viewer, and names its terminal',
    async () => {
      const posts = await runHook('PermissionRequest', {
        tool_input: { command: 'ls' },
        tool_name: 'Bash',
      });
      const post = posts.find((p) => p.data.category === 'permission');
      assert(post, 'no permission POST');
      assert(!post.skipPush, 'permission push was skipped');
      assert(post.waitForResponse === true, 'request is not awaiting a response');
      assert(post.data.terminalId === 'term_test', 'terminalId missing');
    }
  );

  await runTest('a question names its terminal', async () => {
    const posts = await runHook('PreToolUse', {
      tool_input: {
        questions: [{ options: [{ label: 'A' }, { label: 'B' }], question: 'Which?' }],
      },
      tool_name: 'AskUserQuestion',
    });
    const post = posts.find((p) => p.data.category === 'question');
    assert(post, 'no question POST');
    assert(post.data.terminalId === 'term_test', 'terminalId missing');
  });

  await runTest('a phone decision is written in the PermissionRequest shape', async () => {
    const posts = await runHook(
      'PermissionRequest',
      { tool_input: { command: 'ls' }, tool_name: 'Bash' },
      'allow'
    );
    const output = JSON.parse(posts.stdout).hookSpecificOutput;
    assert(output.decision?.behavior === 'allow', `got ${posts.stdout}`);
  });

  for (const hook of ['SessionStart', 'SessionEnd']) {
    await runTest(`${hook} is forwarded without a push`, async () => {
      const posts = await runHook(hook, {});
      const post = posts.find((p) => p.data.terminalId === 'term_test' && p.skipPush === true);
      assert(post?.data.eventType === `session.${hook === 'SessionEnd' ? 'end' : 'start'}`, hook);
    });
  }

  await runTest('a new prompt is forwarded without a push or its text', async () => {
    const posts = await runHook('UserPromptSubmit', { message: 'PROMPT-TEXT' });
    const post = posts.find((p) => p.data.eventType === 'user.prompt');
    assert(post, 'user.prompt not forwarded');
    assert(post.skipPush === true, 'forwarded event must never push');
    assert(post.data.terminalId === 'term_test', 'terminalId missing');
    assert(!JSON.stringify(posts).includes('PROMPT-TEXT'), 'prompt text was sent');
  });

  fs.rmSync(TMP, { force: true, recursive: true });
  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
}

main();
