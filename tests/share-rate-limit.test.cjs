/**
 * Tests for the share-password rate limit: which address an attempt is counted
 * against, and the per-terminal backstop cap. Made-up addresses, injected clock.
 */

'use strict';
require('tsx/cjs');
const assert = require('assert/strict');
const path = require('path');
const {
  MAX_ATTEMPTS_PER_ADDRESS,
  MAX_FAILURES_PER_TERMINAL,
  createShareRateLimiter,
  resolveRateLimitAddress,
} = require(
  path.join(__dirname, '..', 'src', 'lib', 'modules', 'server', 'terminal', 'share-rate-limit.ts')
);

let passed = 0,
  failed = 0;
function runTest(name, fn) {
  try {
    fn();
    console.log(`  PASS  ${name}`);
    passed++;
  } catch (e) {
    console.log(`  FAIL  ${name}\n        ${e.message}`);
    failed++;
  }
}

function resolve(socketPeer, headers, clientAddress = socketPeer) {
  return resolveRateLimitAddress({ clientAddress, headers: new Headers(headers), socketPeer });
}

const LOOPBACKS = ['127.0.0.1', '::1', '::ffff:127.0.0.1'];
const SPOOFED = { 'cf-connecting-ip': '203.0.113.7', 'x-forwarded-for': '198.51.100.9' };

console.log('\nShare rate limit unit tests\n');

runTest('loopback peer with cf-connecting-ip uses the header', () => {
  for (const peer of LOOPBACKS) {
    assert.equal(resolve(peer, SPOOFED), '203.0.113.7', peer);
  }
});

runTest('loopback peer with x-forwarded-for uses its first entry', () => {
  for (const peer of LOOPBACKS) {
    const headers = { 'x-forwarded-for': '198.51.100.9, 10.0.0.2' };
    assert.equal(resolve(peer, headers), '198.51.100.9', peer);
  }
});

runTest('loopback peer without usable headers falls back to the peer', () => {
  assert.equal(resolve('127.0.0.1', {}), '127.0.0.1');
  assert.equal(resolve('127.0.0.1', { 'x-forwarded-for': ' , 10.0.0.2' }), '127.0.0.1');
});

runTest('non-loopback peer ignores headers', () => {
  // LAN, Docker bridge and public peers.
  for (const peer of ['192.168.1.20', '::ffff:172.17.0.1', '2001:db8::5']) {
    assert.equal(resolve(peer, SPOOFED), peer);
  }
});

runTest('a header-derived client address claiming loopback earns no trust', () => {
  assert.equal(resolve('192.168.1.20', SPOOFED, '127.0.0.1'), '127.0.0.1');
});

runTest('missing peer falls back safely', () => {
  assert.equal(resolve(undefined, SPOOFED), 'unknown');
  assert.equal(resolve(undefined, SPOOFED, '192.168.1.20'), '192.168.1.20');
  assert.equal(resolve('192.168.1.20', SPOOFED, undefined), '192.168.1.20');
});

runTest('per-address limit trips per terminal and resets after its window', () => {
  let clock = 1_000;
  const limiter = createShareRateLimiter(() => clock);
  for (let i = 0; i < MAX_ATTEMPTS_PER_ADDRESS; i++) {
    assert.equal(limiter.allowAttempt('192.0.2.1', 'term-1'), true, `attempt ${i}`);
  }
  assert.equal(limiter.allowAttempt('192.0.2.1', 'term-1'), false);
  assert.equal(limiter.allowAttempt('192.0.2.2', 'term-1'), true);
  assert.equal(limiter.allowAttempt('192.0.2.1', 'term-2'), true);
  clock += 60_000;
  limiter.sweep();
  assert.equal(limiter.allowAttempt('192.0.2.1', 'term-1'), true);
});

runTest('per-terminal cap trips regardless of address and resets after its window', () => {
  let clock = 1_000;
  const limiter = createShareRateLimiter(() => clock);
  for (let i = 0; i < MAX_FAILURES_PER_TERMINAL; i++) {
    assert.equal(limiter.isTerminalLocked('term-1'), false, `failure ${i}`);
    assert.equal(limiter.allowAttempt(`192.0.2.${i}`, 'term-1'), true);
    limiter.recordFailure('term-1');
  }
  assert.equal(limiter.isTerminalLocked('term-1'), true);
  assert.equal(limiter.isTerminalLocked('term-2'), false);
  clock += 59_999;
  limiter.sweep();
  assert.equal(limiter.isTerminalLocked('term-1'), true);
  clock += 1;
  assert.equal(limiter.isTerminalLocked('term-1'), false);
});

console.log(`\nResults: ${passed} passed, ${failed} failed, ${passed + failed} total\n`);
process.exit(failed > 0 ? 1 : 0);
