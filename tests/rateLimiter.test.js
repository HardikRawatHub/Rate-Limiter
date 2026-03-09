'use strict';

/**
 * Test suite for the rate limiter middleware.
 * Uses only Node.js built-ins (no external test framework required).
 * Run with:  node tests/rateLimiter.test.js
 */

const { rateLimit, MemoryStore, getClientIp } = require('../src/rateLimiter');

// ─── Tiny test harness ────────────────────────────────────────────────────────

let passed = 0;
let failed = 0;
const errors = [];

function assert(condition, label) {
  if (condition) {
    console.log(`  ✓ ${label}`);
    passed++;
  } else {
    console.error(`  ✗ ${label}`);
    failed++;
    errors.push(label);
  }
}

function assertEqual(a, b, label) {
  const ok = JSON.stringify(a) === JSON.stringify(b);
  if (!ok) {
    console.error(`  ✗ ${label}  (got ${JSON.stringify(a)}, expected ${JSON.stringify(b)})`);
    failed++;
    errors.push(label);
  } else {
    console.log(`  ✓ ${label}`);
    passed++;
  }
}

function section(name) {
  console.log(`\n── ${name} ──`);
}

// ─── Mock helpers ─────────────────────────────────────────────────────────────

function mockReq(ip = '1.2.3.4', headers = {}) {
  return { ip, headers, connection: { remoteAddress: ip }, socket: { remoteAddress: ip } };
}

function mockRes() {
  const headers = {};
  const res = {
    _status: 200,
    _body: null,
    headers,
    setHeader(k, v) { headers[k] = v; },
    status(code) { this._status = code; return this; },
    json(body) { this._body = body; return this; },
  };
  return res;
}

function runMiddleware(middleware, req, res) {
  return new Promise((resolve) => {
    middleware(req, res, () => resolve('next'));
    // If res.json was called, middleware ended the request
    if (res._body !== null) resolve('blocked');
  });
}

// ─── Tests ────────────────────────────────────────────────────────────────────

async function testMemoryStore() {
  section('MemoryStore');

  const store = new MemoryStore();

  const r1 = store.increment('ip1', 60_000);
  assertEqual(r1.count, 1, 'first increment returns count=1');
  assert(r1.resetTime > Date.now(), 'resetTime is in the future');

  const r2 = store.increment('ip1', 60_000);
  assertEqual(r2.count, 2, 'second increment returns count=2');

  const r3 = store.increment('ip2', 60_000);
  assertEqual(r3.count, 1, 'different IP starts fresh');

  assertEqual(store.size(), 2, 'store has 2 entries');

  store.reset();
  assertEqual(store.size(), 0, 'reset clears all entries');
}

async function testWindowReset() {
  section('Window Reset');

  const store = new MemoryStore();
  // Manually insert an expired entry
  store.store.set('ip1', { count: 50, resetTime: Date.now() - 1 });

  const r = store.increment('ip1', 60_000);
  assertEqual(r.count, 1, 'expired window resets count to 1');
}

async function testCleanup() {
  section('Memory Cleanup');

  const store = new MemoryStore();
  store.store.set('old', { count: 10, resetTime: Date.now() - 1 });
  store.store.set('fresh', { count: 5, resetTime: Date.now() + 60_000 });

  store.cleanup();
  assert(!store.store.has('old'), 'expired entry is removed');
  assert(store.store.has('fresh'), 'active entry is kept');
  assertEqual(store.size(), 1, 'only 1 entry remains after cleanup');
}

async function testHeaders() {
  section('Response Headers');

  const mw = rateLimit({ windowMs: 60_000, max: 10 });
  const req = mockReq('10.0.0.1');
  const res = mockRes();

  await runMiddleware(mw, req, res);

  assertEqual(res.headers['X-RateLimit-Limit'], 10, 'X-RateLimit-Limit set to max');
  assertEqual(res.headers['X-RateLimit-Remaining'], 9, 'X-RateLimit-Remaining = 9 after 1st request');
  assert(typeof res.headers['X-RateLimit-Reset'] === 'number', 'X-RateLimit-Reset is a number');
  assert(res.headers['X-RateLimit-Reset'] > Math.floor(Date.now() / 1000), 'X-RateLimit-Reset is in future');
}

async function testAllowsUnderLimit() {
  section('Requests Under Limit Allowed');

  const mw = rateLimit({ windowMs: 60_000, max: 5 });

  for (let i = 1; i <= 5; i++) {
    const res = mockRes();
    const result = await runMiddleware(mw, mockReq('20.0.0.1'), res);
    assertEqual(result, 'next', `request ${i} is allowed`);
    assertEqual(res._status, 200, `request ${i} status is 200`);
  }
}

async function testBlocksOverLimit() {
  section('Requests Over Limit Blocked');

  const mw = rateLimit({ windowMs: 60_000, max: 3 });
  const ip = '30.0.0.1';

  // Exhaust limit
  for (let i = 0; i < 3; i++) {
    await runMiddleware(mw, mockReq(ip), mockRes());
  }

  const res = mockRes();
  await runMiddleware(mw, mockReq(ip), res);

  assertEqual(res._status, 429, '4th request returns 429');
  assert(res._body && res._body.error === 'Too Many Requests', 'body contains error message');
  assert(typeof res._body.retryAfter === 'number', 'body contains retryAfter');
  assert(typeof res.headers['Retry-After'] === 'number', 'Retry-After header is set');
}

async function testRemainingDecrement() {
  section('Remaining Header Decrements');

  const mw = rateLimit({ windowMs: 60_000, max: 5 });
  const ip = '40.0.0.1';

  for (let i = 1; i <= 5; i++) {
    const res = mockRes();
    await runMiddleware(mw, mockReq(ip), res);
    assertEqual(res.headers['X-RateLimit-Remaining'], 5 - i, `remaining = ${5 - i} after request ${i}`);
  }
}

async function testIsolationByIP() {
  section('IP Isolation');

  const mw = rateLimit({ windowMs: 60_000, max: 2 });

  // Exhaust ip-A
  for (let i = 0; i < 2; i++) await runMiddleware(mw, mockReq('50.0.0.1'), mockRes());

  const resA = mockRes();
  await runMiddleware(mw, mockReq('50.0.0.1'), resA);
  assertEqual(resA._status, 429, 'ip-A is rate limited');

  // ip-B should be unaffected
  const resB = mockRes();
  const result = await runMiddleware(mw, mockReq('50.0.0.2'), resB);
  assertEqual(result, 'next', 'ip-B is not affected by ip-A limit');
}

async function testCustomMessage() {
  section('Custom Message & Status Code');

  const mw = rateLimit({ windowMs: 60_000, max: 1, message: 'Slow down!', statusCode: 503 });
  const ip = '60.0.0.1';

  await runMiddleware(mw, mockReq(ip), mockRes()); // use the 1 allowed

  const res = mockRes();
  await runMiddleware(mw, mockReq(ip), res);

  assertEqual(res._status, 503, 'custom statusCode used');
  assertEqual(res._body.error, 'Slow down!', 'custom message used');
}

async function testSkipFunction() {
  section('Skip Function');

  const mw = rateLimit({
    windowMs: 60_000,
    max: 1,
    skip: (req) => req.ip === '127.0.0.1',
  });
  const ip = '127.0.0.1';

  // Even after "exhausting" limit, skipped requests go through
  for (let i = 0; i < 5; i++) {
    const res = mockRes();
    const result = await runMiddleware(mw, mockReq(ip), res);
    assertEqual(result, 'next', `skipped request ${i + 1} allowed`);
  }
}

async function testOnLimitReachedCallback() {
  section('onLimitReached Callback');

  let callbackFired = false;
  const mw = rateLimit({
    windowMs: 60_000,
    max: 1,
    onLimitReached: () => { callbackFired = true; },
  });
  const ip = '70.0.0.1';

  await runMiddleware(mw, mockReq(ip), mockRes());
  await runMiddleware(mw, mockReq(ip), mockRes());

  assert(callbackFired, 'onLimitReached callback is invoked');
}

async function testXForwardedFor() {
  section('X-Forwarded-For Header');

  const req = {
    headers: { 'x-forwarded-for': '203.0.113.5, 10.0.0.1' },
    connection: {},
    socket: {},
  };
  const ip = getClientIp(req);
  assertEqual(ip, '203.0.113.5', 'extracts first IP from X-Forwarded-For');
}

async function testCustomKeyGenerator() {
  section('Custom Key Generator');

  const mw = rateLimit({
    windowMs: 60_000,
    max: 2,
    keyGenerator: (req) => req.headers['x-api-key'] || 'anonymous',
  });

  const reqA = { ip: '1.1.1.1', headers: { 'x-api-key': 'key-abc' }, connection: {}, socket: {} };
  const reqB = { ip: '2.2.2.2', headers: { 'x-api-key': 'key-abc' }, connection: {}, socket: {} };

  await runMiddleware(mw, reqA, mockRes());
  await runMiddleware(mw, reqB, mockRes()); // same API key, different IP

  const res = mockRes();
  await runMiddleware(mw, reqA, res);
  assertEqual(res._status, 429, 'same API key limited even from different IPs');
}

async function testInvalidOptions() {
  section('Invalid Options');

  let threw = false;
  try { rateLimit({ windowMs: -1 }); } catch { threw = true; }
  assert(threw, 'throws on negative windowMs');

  threw = false;
  try { rateLimit({ windowMs: 1000, max: 0 }); } catch { threw = true; }
  assert(threw, 'throws on max=0');
}

// ─── Runner ───────────────────────────────────────────────────────────────────

async function run() {
  console.log('Rate Limiter — Test Suite\n' + '='.repeat(40));

  await testMemoryStore();
  await testWindowReset();
  await testCleanup();
  await testHeaders();
  await testAllowsUnderLimit();
  await testBlocksOverLimit();
  await testRemainingDecrement();
  await testIsolationByIP();
  await testCustomMessage();
  await testSkipFunction();
  await testOnLimitReachedCallback();
  await testXForwardedFor();
  await testCustomKeyGenerator();
  await testInvalidOptions();

  console.log('\n' + '='.repeat(40));
  console.log(`Results: ${passed} passed, ${failed} failed`);

  if (failed > 0) {
    console.error('\nFailed tests:');
    errors.forEach((e) => console.error(`  • ${e}`));
    process.exit(1);
  } else {
    console.log('\n🎉 All tests passed!');
  }
}

run().catch((err) => {
  console.error('Unexpected error in test runner:', err);
  process.exit(1);
});
