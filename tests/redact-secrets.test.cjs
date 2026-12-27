/**
 * Secret masking in notification text: the pure masker, then the real /api/notify handler.
 * HOME and SHOOTER_HOME are a fresh temp directory and every push sender is a fake, so
 * nothing leaves the process. Every secret here is made up and assembled from pieces.
 */

'use strict';

const fs = require('fs');
const Module = require('module');
const os = require('os');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'shooter-redact-'));
process.env.HOME = TMP;
process.env.SHOOTER_HOME = path.join(TMP, '.shooter');

const SRC = path.join(__dirname, '..', 'src');

function stub(name, source) {
  const file = path.join(TMP, name);
  fs.writeFileSync(file, source);
  return file;
}

const STUBS = {
  $env: stub('env.cjs', "exports.env = { API_KEY: 'test-key' };\n"),
  '@sveltejs/kit': stub('kit.cjs', 'exports.json = (body, init) => Response.json(body, init);\n'),
  'apn/library-apns': stub(
    'apns.cjs',
    'exports.LibraryAPNsService = class { isConfigured() { return false; } };\n'
  ),
  'fcm/fcm-service': stub('fcm.cjs', 'exports.isFCMConfigured = () => false;\n'),
  'webpush/web-push-service': stub(
    'web.cjs',
    `exports.isWebPushConfigured = () => true;
exports.sendWebPushMulti = async (subs, payload) => {
  globalThis.__pushed.push(payload);
  return { failureCount: 0, results: [], staleEndpoints: [], successCount: 1 };
};\n`
  ),
  'webpush/web-push-store': stub(
    'web-store.cjs',
    "exports.webPushStore = { listActive: () => [{ endpoint: 'fake' }] };\n"
  ),
};
globalThis.__pushed = [];

const resolveFilename = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  if (request === '$env/dynamic/private') {
    return STUBS.$env;
  }
  if (request === '@sveltejs/kit') {
    return STUBS['@sveltejs/kit'];
  }
  // tsx may hand over "$lib/..." or the file path it already resolved it to.
  const bare = request.replace(/\.(js|ts)$/, '');
  const fake = Object.keys(STUBS).find((name) => bare.endsWith(`/modules/server/${name}`));
  if (fake) {
    return STUBS[fake];
  }
  const mapped = bare.startsWith('$lib/') ? path.join(SRC, 'lib', bare.slice(5)) : request;
  return resolveFilename.call(this, mapped, ...rest);
};

require('tsx/cjs');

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
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) {
    throw new Error(`${label}: expected ${e}, got ${a}`);
  }
}

// Long enough to look like a secret to the masker, not to a secret scanner.
const FAKE = ['fake', 'value', '0000', 'not', 'real'].join('');
const fakeKey = (prefix) => prefix + FAKE;
const M = '[masked]';

const URL_X = 'https://a.example.invalid/x';
const TARGET = '/tmp-example/x';

const MASKED = [
  [
    `curl -H "Authorization: Bearer ${FAKE}" https://x.test`,
    `curl -H "Authorization: Bearer ${M}" https://x.test`,
  ],
  [`curl -H 'authorization: token ${FAKE}'`, `curl -H 'authorization: token ${M}'`],
  [`Authorization: Basic ${FAKE}==`, `Authorization: Basic ${M}`],
  [`use Bearer ${FAKE} here`, `use Bearer ${M} here`],
  // Each cookie pair has its own value.
  [`-H "Cookie: sid=${FAKE}; theme=dark" x`, `-H "Cookie: sid=${M}; theme=${M}" x`],
  [`Set-Cookie: sid=${FAKE}; Path=/`, `Set-Cookie: sid=${M}; Path=/`],
  [`Cookie: a="${FAKE}"`, `Cookie: a="${M}"`],
  // What follows a token stays.
  ...[';', ' &&', ' ||', ' |', ' &', '\n', ' >'].map((sep) => [
    `echo cookie: a=${FAKE}${sep} do-thing ${TARGET}`,
    `echo cookie: a=${M}${sep} do-thing ${TARGET}`,
  ]),
  [
    `curl -H 'Cookie: sid=${FAKE}; a=b' ${URL_X}; do-thing ${TARGET}`,
    `curl -H 'Cookie: sid=${M}; a=b' ${URL_X}; do-thing ${TARGET}`,
  ],
  // By design a value under four characters, such as a=b here, stays visible.
  [
    `do-thing -c "curl -H 'Cookie: sid=${FAKE}; a=b' x"`,
    `do-thing -c "curl -H 'Cookie: sid=${M}; a=b' x"`,
  ],
  [`-H "Cookie: sid=${FAKE}; t=$(date)"`, `-H "Cookie: sid=${M}; t=$(date)"`],
  [`Authorization: ${FAKE}|tee ${TARGET}`, `Authorization: ${M}|tee ${TARGET}`],
  [`TOKEN=${FAKE};do-thing ${TARGET}`, `TOKEN=${M};do-thing ${TARGET}`],
  [`TOKEN=${FAKE}$(do-thing ${TARGET})`, `TOKEN=${M}$(do-thing ${TARGET})`],
  [`host TOKEN="${FAKE};do-thing ${TARGET}"`, `host TOKEN="${M};do-thing ${TARGET}"`],
  [`PASSWORD='${FAKE};b&&c' run`, `PASSWORD='${M};b&&c' run`],
  [`PASSWORD="${FAKE} more words" run`, `PASSWORD="${M} more words" run`],
  [`PASSWORD="${FAKE}" ./run.sh`, `PASSWORD="${M}" ./run.sh`],
  [`password = "${FAKE}"`, `password = "${M}"`],
  [`PGPASSWORD=${FAKE}(x psql -h db`, `PGPASSWORD=${FAKE}(x psql -h db`],
  [`PGPASSWORD=${FAKE}!x psql -h db`, `PGPASSWORD=${M}!x psql -h db`],
  [`API_KEY=${FAKE} pnpm test`, `API_KEY=${M} pnpm test`],
  [`export GITHUB_TOKEN="${FAKE}"`, `export GITHUB_TOKEN="${M}"`],
  [`AWS_SECRET_ACCESS_KEY='${FAKE}' aws s3 ls`, `AWS_SECRET_ACCESS_KEY='${M}' aws s3 ls`],
  [`PGPASSWORD=${FAKE} psql -h db`, `PGPASSWORD=${M} psql -h db`],
  [`STRIPE_KEY=${FAKE}`, `STRIPE_KEY=${M}`],
  [`${URL_X}?access_token=${FAKE}&page=2`, `${URL_X}?access_token=${M}&page=2`],
  [`{"password": "${FAKE}"}`, `{"password": "${M}"}`],
  [`-H "X-Api-Key: ${FAKE}"`, `-H "X-Api-Key: ${M}"`],
  [`login --password ${FAKE} --user bob`, `login --password ${M} --user bob`],
  [`deploy --token="${FAKE}"`, `deploy --token="${M}"`],
  [`PASSWORD="${FAKE}\\"tail" run`, `PASSWORD="${M}\\"tail" run`],
  [`app --secret=${FAKE}`, `app --secret=${M}`],
  // The notifier cuts long commands, so a quoted value can lose its closing quote.
  [`TOKEN="${FAKE}…`, `TOKEN="${M}…`],
  [`git clone https://bob:${FAKE}@git.test/r.git`, `git clone https://bob:${M}@git.test/r.git`],
  [`redis-cli -u redis://:${FAKE}@cache:6379`, `redis-cli -u redis://:${M}@cache:6379`],
  ...['sk-', 'sk-proj-', 'sk_live_', 'ghp_', 'gho_', 'github_pat_', 'xoxb-', 'AIza'].map((p) => [
    `echo ${fakeKey(p)} | cat`,
    `echo ${M} | cat`,
  ]),
  [`aws configure set id ${'AKIA' + 'FAKE0'.repeat(3) + 'F'}`, `aws configure set id ${M}`],
  [`jwt ${['eyJ' + FAKE, FAKE, FAKE].join('.')} end`, `jwt ${M} end`],
];

const UNCHANGED = [
  'git log --oneline 6dabbf5f0c3a4b2d9e8f7a6b5c4d3e2f1a0b9c8d',
  'rm -rf ./build && pnpm run build',
  'cat src/lib/modules/server/auth.ts',
  'curl -H "Authorization: Bearer $API_KEY" https://x.test',
  'curl -H "Authorization: Bearer ${TOKEN}" https://x.test',
  'TOKEN=$(cat ./token.txt) pnpm start',
  'MAX_TOKENS=4096 PASSWORD_FILE=/run/secrets/db node app.js',
  'SSH_KEY=~/.ssh/id_ed25519 ./deploy.sh',
  'gh auth login --with-token < token.txt',
  'docker login --password-stdin',
  'Authorization: required for this endpoint',
  'Bearer authentication is enabled',
  'Token: expired. Secret: rotate it',
  'git checkout -b fix/task-runner-timeouts-2026',
  'npm i sk-learn-style-utilities-for-everyone',
  'git clone ssh://git@git.test:22/r.git',
  'open http://localhost:54007/terminals',
  'grep -rn "password=" src',
  'psql -c "select * from t where sort_key=created_at"',
  'docker build --secret id=npmrc,src=.npmrc .',
  'docker build --secret=id=npmrc,src=.npmrc .',
  'open http://host.test:8080?to=someone@host.test',
  'Edit — /Users/someone/project/.env.example',
  'export TOKEN="x$(do-thing /tmp-example/work)"',
  'git clone https://bob:x$(id)@git.test/r.git',
  'git clone https://bob:x;reboot@git.test/r.git',
  'echo cookie: a=$(do-thing /tmp-example/x)',
  // A quote that closes a string is not followed by a value.
  `do-thing -H 'X-Auth-Token: '"$T" --verb remove ${URL_X}`,
  `do-thing -d 'token='"$TOKEN" ${URL_X} --verb remove`,
  `do-thing -d 'password='"$P" ${URL_X} --verb remove`,
  // Short values.
  `host TOKEN="abcd;do-thing ${TARGET}"`,
  `do-thing -c "Cookie: a=b; do-more ${TARGET}"`,
  `echo 'a' # say "\ngrep "token="abc;do-thing ${TARGET}`,
  `echo "password=";do-thing ${TARGET};echo "done"`,
  `echo "password=">${TARGET} "done"`,
  `do-thing -c "echo 'token='; do-more ${TARGET}; echo 'done'"`,
  'TOKEN= do-thing-now',
  // References and calls are not values.
  'API_KEY=process.env.API_KEY node app.js',
  'password = process.env.DB_PASSWORD',
  'const token=req.headers.token;',
  '{ token: process.env.API_TOKEN, retries: 3 }',
  'token=readToken() && ./run.sh',
  'const token = getToken(user, scope)',
];

const LABELS = [
  'Authorization: Bearer ',
  'Authorization: ',
  'use Bearer ',
  'Cookie: sid=',
  'Set-Cookie: a=b; sid=',
  'TOKEN=',
  'PASSWORD=',
  'API_KEY=',
  'STRIPE_KEY=',
  '?access_token=',
  'X-Auth-Token: ',
  'password = ',
  '{"password": ',
  '--password ',
  '--token=',
  'https://bob:',
];
const BEFORE = ['', 'do-thing -H "', "do-thing -d '", 'do-thing -c "', "# don't\ndo-thing "];
const AFTER_LABEL = ['', '"', "'"];
const TAILS = [
  '',
  `'"$T" --verb remove ${URL_X}`,
  `"$TOKEN" ${URL_X} --verb remove`,
  `;do-thing ${TARGET}"`,
  `; do-thing ${TARGET}`,
  `&&do-thing ${TARGET}`,
  `|do-thing`,
  `>${TARGET}`,
  `$(do-thing ${TARGET})`,
  '`do-thing`',
  `\ndo-thing ${TARGET}`,
  ` do-thing ${TARGET}`,
  `" do-thing ${TARGET}`,
  `' do-thing ${TARGET}`,
  `\\"; do-thing`,
  `(do-thing)`,
  `[0] do-thing`,
  `{do-thing,do-more}`,
  `!do-thing #do-more *? <x>`,
  `@git.test/r.git do-thing`,
  `…`,
];

// The safe set, written out here so that the test does not lean on the module under test.
const PLAIN = /^[A-Za-z0-9_\-./+=~%@:,]$/;

/**
 * Walks input and output together. Where the output has the mask, the input may give up one or
 * more plain characters; everywhere else the two are equal. `at` holds every input position that
 * can line up with the output position, since where a masked token ends is not known in advance.
 */
function onlyPlainTokensMasked(input, output) {
  let at = new Set([0]);
  for (let o = 0; o < output.length && at.size; ) {
    const next = new Set();
    if (output.startsWith(M, o)) {
      for (const from of at) {
        for (let i = from; i < input.length && PLAIN.test(input[i]); i++) {
          next.add(i + 1);
        }
      }
      o += M.length;
    } else {
      for (const i of at) {
        if (input[i] === output[o]) {
          next.add(i + 1);
        }
      }
      o++;
    }
    at = next;
  }
  return at.has(input.length);
}

function generated() {
  const inputs = [];
  for (const before of BEFORE) {
    for (const label of LABELS) {
      for (const quote of AFTER_LABEL) {
        for (const value of ['', FAKE, `${FAKE} more`]) {
          for (const tail of TAILS) {
            inputs.push(before + label + quote + value + tail);
          }
        }
      }
    }
  }
  return inputs;
}

async function main() {
  console.log('\nsecret masking tests\n');

  const { maskSecrets } = require(
    path.join(SRC, 'lib', 'modules', 'server', 'push', 'redact-secrets.ts')
  );

  await runTest('masks each secret shape', () => {
    for (const [input, expected] of MASKED) {
      assertEqual(maskSecrets(input), expected, input);
    }
  });

  await runTest('leaves ordinary commands and prose alone', () => {
    for (const input of UNCHANGED) {
      assertEqual(maskSecrets(input), input, 'unchanged');
    }
  });

  await runTest('a mask replaces plain characters and nothing else', () => {
    // The check itself has to refuse a mask that takes anything else.
    for (const [input, output] of [
      ['a b', M],
      ['a;b', M],
      ['a"b', `a${M}`],
      ['ab', `a${M}b`],
      ['ab c', `${M}c`],
    ]) {
      assertEqual(onlyPlainTokensMasked(input, output), false, `check accepts ${output}`);
    }

    let masks = 0;
    for (const input of [...MASKED.map(([text]) => text), ...UNCHANGED, ...generated()]) {
      const output = maskSecrets(input);
      assertEqual(onlyPlainTokensMasked(input, output), true, `${input} -> ${output}`);
      masks += output.includes(M) ? 1 : 0;
    }
    assertEqual(masks > 1000, true, 'the generated set reaches the masks');
  });

  await runTest('stays fast on a long unbroken input', () => {
    const start = Date.now();
    for (const chunk of [
      'a',
      'a-',
      'TOKEN',
      '://a:',
      'Cookie: a=;',
      'eyJa.',
      'sk-',
      'eyJ-',
      'token=a(',
      'token=a.',
      '"cookie: a=;',
      'cookie: a=1; ',
      'a=cookie:b=1; ',
      'token:',
      'token=',
      'password: ',
      '--token ',
      'bearer ',
      'authorization: ',
      '_KEY=',
      'token.',
    ]) {
      maskSecrets(chunk.repeat(20000));
    }
    assertEqual(Date.now() - start < 1000, true, 'under 1 s');
  });

  const route = (name) => require(path.join(SRC, 'routes', 'api', name, '+server.ts'));
  const notify = route('notify');
  const decide = require(path.join(SRC, 'routes', 'api', 'decide', '[requestId]', '+server.ts'));

  const request = (body) =>
    new Request('http://localhost/', {
      body: body && JSON.stringify(body),
      headers: { Authorization: 'Bearer test-key', 'Content-Type': 'application/json' },
      method: body ? 'POST' : 'GET',
    });

  const command = `API_KEY=${FAKE} ./run.sh`;
  const masked = `API_KEY=${M} ./run.sh`;

  await runTest(
    'the pushed, listed and Decide text is masked; ids and toolInput are not',
    async () => {
      const res = await notify.POST({
        request: request({
          data: {
            category: 'permission',
            command,
            description: command,
            requestId: 'req1',
            toolInput: { command },
            toolName: 'Bash',
          },
          message: command,
          options: [{ hint: command, id: 'option_1', label: command }],
          question: command,
          subtitle: command,
          title: command,
          waitForResponse: true,
        }),
      });
      assertEqual(res.status, 200, 'status');

      const [pushed] = globalThis.__pushed;
      assertEqual(pushed.title, masked, 'pushed title');
      assertEqual(pushed.body, masked, 'pushed body');
      assertEqual(
        [pushed.data.command, pushed.data.description],
        [masked, masked],
        'pushed data strings'
      );
      assertEqual('toolInput' in pushed.data, false, 'toolInput in the push');
      assertEqual(JSON.stringify(pushed).includes(FAKE), false, 'secret anywhere in the push');

      const listed = await notify.GET({ request: request(), url: new URL('http://localhost/') });
      const [record] = (await listed.json()).notifications;
      assertEqual([record.title, record.message], [masked, masked], 'history');
      assertEqual(JSON.stringify(record).includes(FAKE), false, 'secret in the record');
      assertEqual('toolInput' in record.data, false, 'toolInput in history');

      const view = await (
        await decide.GET({ params: { requestId: 'req1' }, request: request() })
      ).json();
      assertEqual(view.question, masked, 'question');
      assertEqual(view.options, [{ hint: masked, id: 'option_1', label: masked }], 'options');
      assertEqual(view.toolInput, { command }, 'toolInput');
    }
  );

  await runTest('no string in a history record or the GET response is unmasked', async () => {
    const res = await notify.POST({
      request: request({
        data: {
          command,
          description: command,
          eventType: 'tool.before',
          message: command,
          project: command,
          source: command,
          tool: command,
          toolInput: { command },
          toolResponse: { lines: [command] },
        },
        message: 'tool.before',
        skipPush: true,
        title: 'Autopilot activity',
      }),
    });
    assertEqual(res.status, 200, 'status');

    const listed = await notify.GET({ request: request(), url: new URL('http://localhost/') });
    const response = await listed.json();
    assertEqual(response.notifications.length, 2, 'records');
    assertEqual(JSON.stringify(response).includes(FAKE), false, 'secret in the response');
    const [{ data }] = response.notifications;
    assertEqual([data.command, data.toolResponse.lines], [masked, [masked]], 'masked data');
  });

  fs.rmSync(TMP, { force: true, recursive: true });
  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
}

main();
