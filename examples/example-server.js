'use strict';

/**
 * example-server.js
 *
 * Demonstrates the rate limiter with Node's built-in http module.
 * No external dependencies required.
 *
 * Run:  node examples/example-server.js
 * Test: node examples/example-server.js --demo
 */

const http = require('http');
const { rateLimit } = require('../src/rateLimiter');

// ─── Build a tiny Express-compatible adapter ──────────────────────────────────
// The middleware expects (req, res, next) with res.setHeader / res.status / res.json.
// Node's raw http.ServerResponse already has setHeader, so we only need to add
// status() and json() shims.

function augmentRes(res) {
  res.status = function (code) {
    this.statusCode = code;
    return this;
  };
  res.json = function (obj) {
    const body = JSON.stringify(obj);
    this.setHeader('Content-Type', 'application/json');
    this.setHeader('Content-Length', Buffer.byteLength(body));
    this.end(body);
  };
  return res;
}

// ─── Route handlers ───────────────────────────────────────────────────────────

function handleRoot(req, res) {
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify({
    message: 'Hello! Rate limit headers are attached to every response.',
    endpoints: [
      'GET /        – this message',
      'GET /info    – server info',
      'GET /strict  – very tight limit (3 req/min)',
    ],
  }));
}

function handleInfo(req, res) {
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify({ uptime: process.uptime(), node: process.version }));
}

function handleStrict(req, res) {
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify({ message: 'You reached the strict endpoint!' }));
}

// ─── Rate limiters ────────────────────────────────────────────────────────────

// Global limiter: 20 req / 60 s
const globalLimiter = rateLimit({
  windowMs: 60_000,
  max: 20,
  onLimitReached: (req) => {
    console.warn(`[rate-limit] IP ${req.ip || req.socket.remoteAddress} exceeded global limit`);
  },
});

// Strict limiter for /strict: 3 req / 60 s
const strictLimiter = rateLimit({
  windowMs: 60_000,
  max: 3,
  message: 'This endpoint is heavily rate-limited. Try again later.',
});

// ─── Middleware runner ────────────────────────────────────────────────────────

function applyMiddleware(middlewares, req, res, finalHandler) {
  let index = 0;

  function next() {
    if (index < middlewares.length) {
      const mw = middlewares[index++];
      mw(req, res, next);
    } else {
      finalHandler(req, res);
    }
  }

  next();
}

// ─── Server ───────────────────────────────────────────────────────────────────

const PORT = process.env.PORT || 3000;

const server = http.createServer((req, res) => {
  augmentRes(res);

  // Attach ip like Express does
  req.ip = req.socket.remoteAddress;

  const url = req.url.split('?')[0];

  if (url === '/strict') {
    applyMiddleware([globalLimiter, strictLimiter], req, res, handleStrict);
  } else if (url === '/info') {
    applyMiddleware([globalLimiter], req, res, handleInfo);
  } else {
    applyMiddleware([globalLimiter], req, res, handleRoot);
  }
});

// ─── Demo mode (fires requests against self) ──────────────────────────────────

if (process.argv.includes('--demo')) {
  server.listen(PORT, '127.0.0.1', async () => {
    console.log(`\nDemo server listening on http://127.0.0.1:${PORT}`);
    console.log('Firing 5 rapid requests to /...\n');

    for (let i = 1; i <= 5; i++) {
      await new Promise((resolve) => {
        const options = {
          hostname: '127.0.0.1',
          port: PORT,
          path: '/',
          method: 'GET',
        };

        const req = http.request(options, (res) => {
          let data = '';
          res.on('data', (chunk) => (data += chunk));
          res.on('end', () => {
            console.log(`Request ${i}: HTTP ${res.statusCode}`);
            console.log(`  X-RateLimit-Limit:     ${res.headers['x-ratelimit-limit']}`);
            console.log(`  X-RateLimit-Remaining: ${res.headers['x-ratelimit-remaining']}`);
            console.log(`  X-RateLimit-Reset:     ${res.headers['x-ratelimit-reset']}`);
            resolve();
          });
        });

        req.on('error', (err) => { console.error(err.message); resolve(); });
        req.end();
      });
    }

    console.log('\nFiring 4 requests to /strict (limit is 3)...\n');

    for (let i = 1; i <= 4; i++) {
      await new Promise((resolve) => {
        const options = {
          hostname: '127.0.0.1',
          port: PORT,
          path: '/strict',
          method: 'GET',
        };

        const req = http.request(options, (res) => {
          let data = '';
          res.on('data', (chunk) => (data += chunk));
          res.on('end', () => {
            const body = JSON.parse(data);
            console.log(`/strict request ${i}: HTTP ${res.statusCode}`);
            if (res.statusCode === 429) {
              console.log(`  ⛔ Blocked — ${body.error} (retry in ${body.retryAfter}s)`);
            } else {
              console.log(`  ✓  ${body.message}`);
            }
            resolve();
          });
        });

        req.on('error', (err) => { console.error(err.message); resolve(); });
        req.end();
      });
    }

    server.close();
    console.log('\nDemo complete.');
  });
} else {
  // Normal server mode
  server.listen(PORT, () => {
    console.log(`\nRate-limiter example server running on http://localhost:${PORT}`);
    console.log('Endpoints:');
    console.log(`  GET http://localhost:${PORT}/        (global limit: 20 req/min)`);
    console.log(`  GET http://localhost:${PORT}/info    (global limit: 20 req/min)`);
    console.log(`  GET http://localhost:${PORT}/strict  (strict limit: 3 req/min)`);
    console.log('\nPress Ctrl+C to stop.\n');
  });
}

module.exports = server; // exported for potential integration tests
