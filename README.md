# Rate Limiter Middleware

A configurable, memory-efficient rate-limiting middleware. No external dependencies — pure Node.js.

---

## Quick Start

```js
const { rateLimit } = require('./src/rateLimiter');

// Express / Connect
app.use(rateLimit({
  windowMs: 60_000,   // 1 minute
  max: 100,           // 100 requests per window
}));
```

---

## Options

| Option               | Type       | Default              | Description                                          |
|----------------------|------------|----------------------|------------------------------------------------------|
| `windowMs`           | `number`   | `60000`              | Time window in milliseconds                          |
| `max`                | `number`   | `100`                | Maximum requests allowed per window                  |
| `message`            | `string`   | `'Too Many Requests'`| Response body message when limit is exceeded         |
| `statusCode`         | `number`   | `429`                | HTTP status code when limit is exceeded              |
| `keyGenerator`       | `function` | IP address           | `(req) => string` — custom key per request           |
| `skip`               | `function` | `null`               | `(req) => bool` — skip limiting when returns `true`  |
| `onLimitReached`     | `function` | `null`               | Called with `(req, res)` when limit is hit           |
| `store`              | `object`   | `MemoryStore`        | Custom store (see below)                             |
| `cleanupIntervalMs`  | `number`   | `windowMs`           | How often stale entries are purged from memory       |

---

## Response Headers

Every response includes:

```
X-RateLimit-Limit:     100          # configured max
X-RateLimit-Remaining: 95           # requests left in current window
X-RateLimit-Reset:     1640000000   # Unix timestamp (seconds) when window resets
```

When the limit is exceeded, an additional header is added:

```
Retry-After: 42    # seconds until the window resets
```

---

## Examples

### Different limits per route

```js
const apiLimiter    = rateLimit({ windowMs: 60_000, max: 100 });
const strictLimiter = rateLimit({ windowMs: 60_000, max: 5   });

app.use('/api',    apiLimiter);
app.use('/login',  strictLimiter);
```

### Skip internal traffic

```js
app.use(rateLimit({
  windowMs: 60_000,
  max: 100,
  skip: (req) => req.ip === '127.0.0.1',
}));
```

### Rate limit by API key

```js
app.use(rateLimit({
  windowMs: 60_000,
  max: 1000,
  keyGenerator: (req) => req.headers['x-api-key'] || req.ip,
}));
```

### Log when a client hits the limit

```js
app.use(rateLimit({
  windowMs: 60_000,
  max: 100,
  onLimitReached: (req, res) => {
    console.warn(`Rate limit hit by ${req.ip}`);
  },
}));
```

---

## Running the project

```bash
# Run the test suite
node tests/rateLimiter.test.js
# or
npm test

# Start the example server (http://localhost:3000)
npm start

# Run the self-contained demo (fires requests and prints results)
npm run demo
```

---

## Custom Store

Implement your own store (e.g. Redis-backed) by providing an object with:

```js
{
  increment(key, windowMs) → { count, resetTime },
  get(key)                  → { count, resetTime } | null,
  cleanup()                 → void,
  reset()                   → void,
  startCleanup(intervalMs)  → void,   // optional
  stopCleanup()             → void,   // optional
  size()                    → number, // optional
}
```

Pass it as the `store` option:

```js
const myRedisStore = new RedisStore();
app.use(rateLimit({ windowMs: 60_000, max: 100, store: myRedisStore }));
```
