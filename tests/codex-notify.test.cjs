'use strict';

const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const notifier = path.join(__dirname, '..', '.claude', 'hooks', 'notifier.cjs');
const { adaptCodexNotification, adaptCodexEvent } = require(notifier);

const notification = {
  type: 'agent-turn-complete',
  'thread-id': 'codex-thread-fixture',
  'turn-id': 'codex-turn-fixture',
  cwd: __dirname,
  'input-messages': ['Check the notifications.'],
  'last-assistant-message': 'Notifications fixed. Phone alerts are ready. ✓',
};

test('maps the actual notify payload to a deliverable Shooter event', () => {
  const event = adaptCodexNotification(notification);
  assert.equal(event.source, 'codex');
  assert.equal(event.eventType, 'idle_input');
  assert.equal(event.projectName, 'tests');
  assert.equal(event.data.sessionId, notification['thread-id']);
  assert.equal(event.data.turnId, notification['turn-id']);
  assert.equal(event.data.message, notification['last-assistant-message']);
});

test('missing assistant text gets a useful fallback', () => {
  assert.match(adaptCodexNotification({ type: 'agent-turn-complete' }).data.message, /Codex/);
});

test('renders the structured summary and next action as readable notification text', () => {
  const event = adaptCodexNotification({
    ...notification,
    'last-assistant-message': JSON.stringify({
      summary: 'The notification repair is live. ✓',
      next_action: 'Review the two hooks in Codex.',
    }),
  });
  assert.equal(
    event.data.message,
    'The notification repair is live. ✓\n\nNext: Review the two hooks in Codex.'
  );
});

test('omits missing, null and blank next actions', () => {
  for (const nextAction of [undefined, null, '   ']) {
    const event = adaptCodexNotification({
      ...notification,
      'last-assistant-message': JSON.stringify({ summary: 'All done.', next_action: nextAction }),
    });
    assert.equal(event.data.message, 'All done.');
  }
});

test('preserves ordinary prose and JSON that is not a notification summary', () => {
  for (const message of ['Fixed the notification.', '{not valid JSON', '{"answer":42}']) {
    assert.equal(
      adaptCodexNotification({ ...notification, 'last-assistant-message': message }).data.message,
      message
    );
  }
});

test('ignores unsupported notifications', () => {
  for (const value of [null, {}, { type: 'approval-requested' }]) {
    assert.equal(adaptCodexNotification(value), null);
  }
});

test('maps Codex questions from both input tool schemas', () => {
  for (const tool of ['request_user_input', 'functions.request_user_input_async']) {
    const event = adaptCodexEvent({
      hook_event_name: 'PreToolUse',
      session_id: 'question-session',
      tool_name: tool,
      tool_input: {
        questions: [{ title: 'Deploy the fix?', options: ['Yes', 'No'] }],
      },
    });
    assert.equal(event.eventType, 'question');
    assert.equal(event.data.sessionId, 'question-session');
    assert.equal(event.data.questions[0].question, 'Deploy the fix?');
    assert.deepEqual(event.data.questions[0].options, [{ label: 'Yes' }, { label: 'No' }]);
  }
  const event = adaptCodexEvent({ hook_event_name: 'PreToolUse', tool_name: 'Bash' });
  assert.equal(event.eventType, 'tool.before', 'Ordinary tools must not create question pushes');
});

/** Runs the notifier CLI against a fake Shooter server, with an empty temporary HOME. */
async function withShooter(scenario) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'shooter-codex-'));
  const requests = [];
  const server = http.createServer((req, res) => {
    if (req.method === 'GET') {
      res.end(JSON.stringify({ viewerPresent: false }));
      return;
    }
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      requests.push({ url: req.url, body: JSON.parse(body), auth: req.headers.authorization });
      res.end(JSON.stringify({ success: true, coalesced: true }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  async function run(payload, hookEvent) {
    const args = hookEvent ? [notifier, 'codex', hookEvent] : [notifier, 'codex-notify', payload];
    const child = spawn(process.execPath, args, {
      cwd: path.dirname(__dirname),
      env: {
        ...process.env,
        HOME: home,
        API_KEY: 'fixture-key',
        SHOOTER_USE_LOCAL: 'true',
        SHOOTER_LOCAL_PORT: String(server.address().port),
        SHOOTER_TERMINAL_ID: '',
        SHOOTER_DEBUG: 'false',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    child.stdin.end(hookEvent ? payload : '');
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error('Notifier did not finish within five seconds'));
      }, 5000);
      child.on('error', reject);
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({ code, stdout, stderr });
      });
    });
  }
  try {
    await scenario({ home, requests, run });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(home, { force: true, recursive: true });
  }
}

test('CLI reads argv JSON and posts to Shooter with the correct runtime and session', () =>
  withShooter(async ({ requests, run }) => {
    const result = await run(JSON.stringify(notification));
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout, '');
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, '/api/notify');
    assert.equal(requests[0].auth, 'Bearer fixture-key');
    assert.equal(requests[0].body.data.runtime, 'codex');
    assert.equal(requests[0].body.data.project, 'tests');
    assert.equal(requests[0].body.data.sessionId, notification['thread-id']);
    assert.equal(requests[0].body.data.category, 'idle_input');
    assert.match(requests[0].body.message, /Notifications fixed/);
    const structuredResult = await run(
      JSON.stringify({
        ...notification,
        'last-assistant-message': JSON.stringify({
          summary: 'The notification body is readable.',
          next_action: 'Check the phone alert.',
        }),
      })
    );
    assert.equal(structuredResult.code, 0, structuredResult.stderr);
    assert.equal(
      requests[1].body.message,
      'The notification body is readable.\n\nNext: Check the phone alert.\n— codex cli'
    );
    assert.equal((await run('{bad json')).code, 1);
    assert.equal((await run(JSON.stringify({ type: 'unsupported' }))).code, 0);
    assert.equal(requests.length, 2, 'Invalid/unsupported payloads must not send a push');
    const questionResult = await run(
      JSON.stringify({
        hook_event_name: 'PreToolUse',
        session_id: 'question-session',
        tool_name: 'request_user_input',
        tool_input: { questions: [{ question: 'Ship the fix?', options: [{ label: 'Yes' }] }] },
      }),
      'PreToolUse'
    );
    assert.equal(questionResult.code, 0, questionResult.stderr);
    assert.equal(questionResult.stdout, '', 'Question hook must not affect the Codex answer');
    assert.equal(requests[2].body.data.category, 'question');
    assert.match(requests[2].body.message, /Ship the fix/);
    const permissionResult = await run(
      JSON.stringify({
        hook_event_name: 'PermissionRequest',
        session_id: 'permission-session',
        tool_name: 'Bash',
        tool_input: { command: 'printf fixture' },
      }),
      'PermissionRequest'
    );
    assert.equal(permissionResult.code, 0, permissionResult.stderr);
    assert.equal(permissionResult.stdout, '', 'Approval hook must leave Codex approval unchanged');
    assert.equal(requests[3].body.data.category, 'permission');
    assert.equal(requests[3].body.data.sessionId, 'permission-session');
  }));

const INTER_SESSION_TOOLS = ['send_message_to_thread', 'send_message', 'followup_task'];

function permissionRequest(toolName) {
  return {
    hook_event_name: 'PermissionRequest',
    session_id: 'permission-session',
    tool_name: toolName,
    tool_input: {},
  };
}

test("classes only Codex's own inter-session tools as inter-session traffic", () => {
  for (const tool of INTER_SESSION_TOOLS) {
    assert.equal(adaptCodexEvent(permissionRequest(tool)).eventType, 'inter_session_permission');
  }
  for (const tool of ['mcp__slack__send_message', 'mcp__mail__followup_task', 'resend_message']) {
    assert.equal(adaptCodexEvent(permissionRequest(tool)).eventType, 'permission', tool);
  }
});

test("pushes an MCP send_message approval but not Codex's inter-session one", () =>
  withShooter(async ({ requests, run }) => {
    for (const tool of ['send_message', 'mcp__slack__send_message']) {
      const result = await run(JSON.stringify(permissionRequest(tool)), 'PermissionRequest');
      assert.equal(result.code, 0, result.stderr);
    }
    assert.equal(requests.length, 1);
    assert.equal(requests[0].body.data.category, 'permission');
    assert.match(requests[0].body.title + requests[0].body.message, /send_message/);
  }));

function userMessage(...texts) {
  const content = texts.map((text) => ({ type: 'input_text', text }));
  return { type: 'response_item', payload: { type: 'message', role: 'user', content } };
}

/** Lays out the two files the notifier reads: Codex's thread index and one rollout each. */
function writeCodexThreads(home, threads) {
  fs.mkdirSync(path.join(home, '.codex'));
  const rows = Object.entries(threads).map(([id, records]) => {
    const rollout = path.join(home, '.codex', `rollout-${id}.jsonl`);
    fs.writeFileSync(rollout, records.map((record) => JSON.stringify(record)).join('\n'));
    return `('${id}', '${rollout.replaceAll("'", "''")}')`;
  });
  execFileSync('sqlite3', [
    path.join(home, '.codex', 'state_5.sqlite'),
    `create table threads (id text, rollout_path text); insert into threads values ${rows.join()};`,
  ]);
}

const INJECTED = userMessage(
  '# AGENTS.md instructions for /repo\n\nBe brief.',
  '<environment_context>\n</environment_context>'
);
const DELEGATION = '<codex_delegation>\n<input>Fix it</input>\n</codex_delegation>';

async function assertPushed(threads, expected) {
  await withShooter(async ({ home, requests, run }) => {
    writeCodexThreads(home, threads);
    for (const id of Object.keys(threads)) {
      const result = await run(JSON.stringify({ ...notification, 'thread-id': id }));
      assert.equal(result.code, 0, result.stderr);
    }
    assert.deepEqual(
      requests.map((request) => request.body.data.sessionId),
      expected
    );
  });
}

test('mutes a thread whose first task message starts with a delegation marker', () =>
  assertPushed(
    {
      '11111111-1111-4111-8111-111111111111': [INJECTED, userMessage(`\n  ${DELEGATION}`)],
      '22222222-2222-4222-8222-222222222222': [
        userMessage('Controlled by another agent. Report back to it.'),
      ],
    },
    []
  ));

test('keeps pushing when delegation words are only quoted or pasted later', () =>
  assertPushed(
    {
      '33333333-3333-4333-8333-333333333333': [
        INJECTED,
        userMessage('Fix the tests'),
        userMessage(DELEGATION),
      ],
      '44444444-4444-4444-8444-444444444444': [
        userMessage(`Why does this say "controlled by another agent"?\n${DELEGATION}`),
      ],
    },
    ['33333333-3333-4333-8333-333333333333', '44444444-4444-4444-8444-444444444444']
  ));

test('Codex text that reads like agent-team chatter still pushes', () =>
  withShooter(async ({ requests, run }) => {
    const result = await run(
      JSON.stringify({ ...notification, 'last-assistant-message': 'Your review in progress.' })
    );
    assert.equal(result.code, 0, result.stderr);
    assert.equal(requests.length, 1);
    assert.match(requests[0].body.message, /review in progress/);
  }));
