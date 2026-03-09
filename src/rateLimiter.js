'use strict';

/**
 * In-memory store for tracking request counts per IP.
 * Each entry: { count: Number, resetTime: Number (epoch ms) }
 */
class MemoryStore {
  constructor() {
    this.store = new Map();
    // Periodic cleanup to prevent unbounded memory growth
    this._cleanupInterval = null;
  }

  /**
   * Increment the request count for a given key.
   * Returns { count, resetTime } after incrementing.
   */
  increment(key, windowMs) {
    const now = Date.now();
    let entry = this.store.get(key);

    if (!entry || now >= entry.resetTime) {
      // New window
      entry = { count: 1, resetTime: now + windowMs };
    } else {
      entry.count += 1;
    }

    this.store.set(key, entry);
    return { count: entry.count, resetTime: entry.resetTime };
  }

  /**
   * Get current state for a key without incrementing.
   */
  get(key) {
    return this.store.get(key) || null;
  }

  /**
   * Remove all expired entries from the store.
   */
  cleanup() {
    const now = Date.now();
    for (const [key, entry] of this.store) {
      if (now >= entry.resetTime) {
        this.store.delete(key);
      }
    }
  }

  /**
   * Start automatic cleanup every `intervalMs` milliseconds.
   */
  startCleanup(intervalMs) {
    if (this._cleanupInterval) return;
    this._cleanupInterval = setInterval(() => this.cleanup(), intervalMs);
    // Don't block process exit
    if (this._cleanupInterval.unref) {
      this._cleanupInterval.unref();
    }
  }

  /**
   * Stop the cleanup interval.
   */
  stopCleanup() {
    if (this._cleanupInterval) {
      clearInterval(this._cleanupInterval);
      this._cleanupInterval = null;
    }
  }

  /**
   * Current number of tracked IPs (for diagnostics).
   */
  size() {
    return this.store.size;
  }

  /**
   * Reset the entire store (useful for testing).
   */
  reset() {
    this.store.clear();
  }
}

/**
 * Extract the real client IP from the request.
 * Checks X-Forwarded-For (set by proxies/load-balancers) first,
 * then falls back to socket.remoteAddress.
 */
function getClientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (forwarded) {
    // X-Forwarded-For may be "client, proxy1, proxy2"
    return forwarded.split(',')[0].trim();
  }
  return (
    req.ip ||                          // Express sets this
    req.connection?.remoteAddress ||
    req.socket?.remoteAddress ||
    '127.0.0.1'
  );
}

/**
 * rateLimit(options) → Express middleware
 *
 * Options:
 *   windowMs  {number}   Time window in milliseconds  (default: 60_000)
 *   max       {number}   Max requests per window      (default: 100)
 *   message   {string}   Response message when limited (default: 'Too Many Requests')
 *   statusCode {number}  HTTP status when limited      (default: 429)
 *   keyGenerator {fn}    Custom function(req) → string key (default: IP)
 *   skip      {fn}       function(req) → bool; skip limiting when true
 *   onLimitReached {fn}  Called with (req, res) when limit is hit
 *   store     {object}   Custom store (must implement increment/get/cleanup/reset)
 *   cleanupIntervalMs {number} How often to purge stale entries (default: windowMs)
 */
function rateLimit(options = {}) {
  const {
    windowMs = 60_000,
    max = 100,
    message = 'Too Many Requests',
    statusCode = 429,
    keyGenerator = getClientIp,
    skip = null,
    onLimitReached = null,
    store = new MemoryStore(),
    cleanupIntervalMs,
  } = options;

  if (typeof windowMs !== 'number' || windowMs <= 0) {
    throw new TypeError('rateLimit: windowMs must be a positive number');
  }
  if (typeof max !== 'number' || max <= 0) {
    throw new TypeError('rateLimit: max must be a positive number');
  }

  // Start cleanup on the store if it supports it
  if (typeof store.startCleanup === 'function') {
    store.startCleanup(cleanupIntervalMs || windowMs);
  }

  // The actual Express middleware function
  function middleware(req, res, next) {
    // Optionally skip rate limiting for this request
    if (typeof skip === 'function' && skip(req)) {
      return next();
    }

    const key = keyGenerator(req);
    const { count, resetTime } = store.increment(key, windowMs);
    const remaining = Math.max(0, max - count);
    const resetSecs = Math.ceil(resetTime / 1000); // Unix timestamp in seconds

    // Always set the standard rate-limit headers
    res.setHeader('X-RateLimit-Limit', max);
    res.setHeader('X-RateLimit-Remaining', remaining);
    res.setHeader('X-RateLimit-Reset', resetSecs);

    if (count > max) {
      // Retry-After: seconds until the window resets
      const retryAfterSecs = Math.ceil((resetTime - Date.now()) / 1000);
      res.setHeader('Retry-After', retryAfterSecs);

      if (typeof onLimitReached === 'function') {
        onLimitReached(req, res);
      }

      return res
        .status(statusCode)
        .json({ error: message, retryAfter: retryAfterSecs });
    }

    next();
  }

  // Expose internals for testing / inspection
  middleware.store = store;
  middleware.options = { windowMs, max, statusCode };

  return middleware;
}

module.exports = { rateLimit, MemoryStore, getClientIp };
