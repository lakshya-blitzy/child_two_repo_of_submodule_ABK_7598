const cors = require('cors');
const helmet = require('helmet');
const { rateLimit } = require('express-rate-limit');

// Every setting is read once, at module load, because src/server.js builds the middleware chain
// once when it is required. A value re-read per request could only drift away from the middleware
// that was configured with the earlier one.
const DEFAULT_TRUST_PROXY_HOPS = 0;
const DEFAULT_RATE_LIMIT_WINDOW_MS = 60_000;
const DEFAULT_RATE_LIMIT_MAX = 1_000;
const DEFAULT_RATE_LIMIT_AUTH_WINDOW_MS = 60_000;
const DEFAULT_RATE_LIMIT_AUTH_MAX = 300;
const HSTS_MAX_AGE_SECONDS = 31_536_000;
const CORS_MAX_AGE_SECONDS = 600;
// The only methods this service defines, and the only request headers its routes read.
const CORS_METHODS = ['GET', 'POST'];
const CORS_ALLOWED_HEADERS = ['authorization', 'content-type'];
// The service answers every refusal with a single-member envelope, so a throttled request is
// refused in the shape its clients already parse.
const TOO_MANY_REQUESTS = Object.freeze({ error: 'too many requests' });

// Reads a whole-number setting, accepting it only when it parses to a finite integer of at least
// `minimum`; anything else falls back to the documented default, so a typo in the environment can
// never configure a limiter that refuses every request. Windows require a minimum of one because
// express-rate-limit rejects a zero-length window, while a count may be zero — an operator's
// deliberate decision to refuse everything rather than a malformed value.
function readIntegerSetting(raw, fallback, minimum) {
  if (typeof raw !== 'string') return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < minimum) return fallback;
  return parsed;
}

// The allowlist is a comma-separated list of exact origins, trimmed and with empty entries
// dropped, so an unset, empty or trailing-comma value permits no cross-origin origin rather than
// every one. Matching is a plain string comparison: no wildcard, no substring or suffix match and
// no case folding, which is what keeps an origin such as https://app.example.evil.test out.
function parseAllowedOrigins(raw) {
  const origins = [];
  if (typeof raw !== 'string') return origins;
  for (const entry of raw.split(',')) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    origins.push(trimmed);
  }
  return origins;
}

// Strict-Transport-Security is an assertion about the transport, so it is emitted only when the
// operator declares that this process is reachable over TLS — served in-process by src/index.js or
// terminated by a proxy in front of it. A browser that stores the assertion for a cleartext
// listener will refuse the working URL for the whole max-age, so anything unset or switched off
// reads as no TLS.
function readTlsEnabled(raw) {
  if (typeof raw !== 'string') return false;
  const value = raw.trim().toLowerCase();
  return value !== '' && value !== '0' && value !== 'false';
}

const allowedOrigins = parseAllowedOrigins(process.env.CORS_ALLOWED_ORIGINS);
// The hop count src/server.js hands to `app.set('trust proxy', ...)`. It exists so the limiter can
// key on the real client behind a proxy, and deliberately does not gate HSTS: an operator running
// a plaintext reverse proxy may set hops for keying alone, which must not assert TLS over cleartext.
const trustProxyHops = readIntegerSetting(process.env.TRUST_PROXY_HOPS, DEFAULT_TRUST_PROXY_HOPS, 0);
const tlsEnabled = readTlsEnabled(process.env.TLS_ENABLED);

// Response-header set for every response the service sends, including its refusals. Every helmet
// default is left in force — the header values come from the package rather than being written out
// here, so they stay current when helmet is upgraded — and only the two things that would assert a
// transport are decided explicitly.
function securityHeaders() {
  return helmet({
    contentSecurityPolicy: {
      useDefaults: true,
      // Exactly one default directive is dropped: upgrade-insecure-requests rewrites http://
      // subresources to https://, asserting a transport in the same way HSTS does on a listener
      // that may be serving cleartext. The policy itself is kept, because Express's own error
      // handler renders HTML for malformed JSON and for an oversized body, and a policy that
      // forbids inline script is what makes that page inert.
      directives: { upgradeInsecureRequests: null },
    },
    // helmet's default HSTS is on, which would assert TLS on a cleartext listener, so it is
    // disabled outright unless TLS_ENABLED says otherwise; with TLS declared, the one-year value
    // is written explicitly rather than taken from the package's shorter default.
    hsts: tlsEnabled ? { maxAge: HSTS_MAX_AGE_SECONDS, includeSubDomains: true } : false,
  });
}

// Cross-origin policy: an exact-match allowlist, the service's own methods and headers, no
// credentials, and the package's own refusal behaviour left untouched. The allowlist is passed as
// the `origin` array rather than as a callback, because the package's documented array handling is
// what produces the intended refusal: a preflight from an origin outside the list is still
// answered 204 with the allow-methods, allow-headers and max-age members, but with no
// Access-Control-Allow-Origin, so the browser sees no origin it may proceed with.
function corsPolicy() {
  const middleware = cors({
    origin: allowedOrigins,
    methods: CORS_METHODS,
    allowedHeaders: CORS_ALLOWED_HEADERS,
    // This service mints no cookie and keeps no session, so allowing credentials would only let a
    // browser attach one the service never issued or validated.
    credentials: false,
    maxAge: CORS_MAX_AGE_SECONDS,
  });

  return function corsPolicyMiddleware(req, res, next) {
    // The package emits Vary only on the responses where it decides an allow-origin, so the header
    // is set here for every response: an intermediate cache that stored one origin's allow header
    // must not replay it to another origin.
    res.vary('Origin');
    middleware(req, res, next);
  };
}

// A custom handler replaces the package's own refusal, so the pacing header is set here: the reset
// time the limiter recorded on this request, in whole seconds and never below one, or one full
// window when the store recorded none.
function retryAfterSeconds(req, windowMs) {
  const resetTime = req.rateLimit ? req.rateLimit.resetTime : undefined;
  const remainingMs = resetTime instanceof Date ? resetTime.getTime() - Date.now() : windowMs;
  return Math.max(1, Math.ceil(remainingMs / 1000));
}

// One limiter bound to one window and one count. No key generator is supplied: the key is the
// client address the package resolves under the `trust proxy` setting src/server.js applies from
// trustProxyHops. Reading X-Forwarded-For unconditionally would let one caller mint unlimited
// counters by inventing a new address on every request.
function createLimiter(windowMs, limit) {
  return rateLimit({
    windowMs,
    limit,
    // The draft-8 RateLimit and RateLimit-Policy members let a well-behaved client pace itself,
    // and the legacy X-RateLimit-* names are left off so there is one set of headers to honour.
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    handler: (req, res) => {
      res.setHeader('Retry-After', String(retryAfterSeconds(req, windowMs)));
      res.status(429).json(TOO_MANY_REQUESTS);
    },
  });
}

// Both limiters built from the current environment: a global bound on every route, and a tighter
// one for the credential-checking shipment routes, which run a whole-registry comparison per request.
function createLimiters() {
  const globalWindowMs = readIntegerSetting(
    process.env.RATE_LIMIT_WINDOW_MS,
    DEFAULT_RATE_LIMIT_WINDOW_MS,
    1,
  );
  const globalMax = readIntegerSetting(process.env.RATE_LIMIT_MAX, DEFAULT_RATE_LIMIT_MAX, 0);
  const authWindowMs = readIntegerSetting(
    process.env.RATE_LIMIT_AUTH_WINDOW_MS,
    DEFAULT_RATE_LIMIT_AUTH_WINDOW_MS,
    1,
  );
  const authMax = readIntegerSetting(process.env.RATE_LIMIT_AUTH_MAX, DEFAULT_RATE_LIMIT_AUTH_MAX, 0);

  return {
    globalLimiter: createLimiter(globalWindowMs, globalMax),
    authLimiter: createLimiter(authWindowMs, authMax),
  };
}

// The instances src/server.js mounts are built here, once, alongside the header and origin
// middleware, so the whole chain is fixed by the environment the process started with.
const { globalLimiter, authLimiter } = createLimiters();

module.exports = {
  securityHeaders,
  corsPolicy,
  createLimiters,
  globalLimiter,
  authLimiter,
  trustProxyHops,
  tlsEnabled,
};
