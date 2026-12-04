const cors = require('cors');
const helmet = require('helmet');
const { rateLimit } = require('express-rate-limit');

// Every setting is read once, at module load, because src/server.js builds the middleware chain
// once when it is required. A value re-read per request could only drift away from the middleware
// that was configured with the earlier one.
const DEFAULT_TRUST_PROXY_HOPS = 0;
// A chain longer than this cannot be verified by an operator, and past it the count stops meaning
// anything: Express's `trust proxy: true` trusts every hop, which makes X-Forwarded-For
// caller-supplied and the limiter's client-address key spoofable.
const MAX_TRUST_PROXY_HOPS = 10;
const DEFAULT_RATE_LIMIT_WINDOW_MS = 60_000;
const DEFAULT_RATE_LIMIT_MAX = 1_000;
const DEFAULT_RATE_LIMIT_AUTH_WINDOW_MS = 60_000;
const DEFAULT_RATE_LIMIT_AUTH_MAX = 300;
// The largest window the limiter's in-memory store accepts. The store validates windowMs into
// 1..2**31-1 because it drives its sweep with Node's setInterval, and reports a value outside that
// range without refusing it — a longer window would load, then sweep every millisecond while the
// counter it should reset effectively never did.
const MAX_RATE_LIMIT_WINDOW_MS = 2 ** 31 - 1;
const HSTS_MAX_AGE_SECONDS = 31_536_000;
const CORS_MAX_AGE_SECONDS = 600;
// The two methods this service defines, and the two request headers a browser caller must be
// allowed to send: the credential the shipment routes read, and the content type express.json()
// decodes.
const CORS_METHODS = ['GET', 'POST'];
const CORS_ALLOWED_HEADERS = ['authorization', 'content-type'];
// The service answers every refusal with a single-member envelope, so a throttled request is
// refused in the shape its clients already parse.
const TOO_MANY_REQUESTS = Object.freeze({ error: 'too many requests' });

// Reads a whole-number setting, accepting it only when the whole trimmed value is a run of decimal
// digits that lands inside the range the control accepts — `minimum` to `maximum` — and falling
// back to the documented default for anything else, so neither a typo nor a value the control
// cannot honour can configure a limiter nobody intended. Windows require a minimum of one because
// express-rate-limit rejects a zero-length window, while a count may be zero — an operator's
// deliberate decision to refuse everything rather than a malformed value.
function readIntegerSetting(raw, fallback, minimum, maximum = Number.MAX_SAFE_INTEGER) {
  if (typeof raw !== 'string') return fallback;
  const text = raw.trim();
  // Number.parseInt would take the leading numeric run of "0x10", "1_000" or "60000ms" and ignore
  // the rest, turning a typo into a configured value, so the whole string is tested first.
  if (!/^\d+$/.test(text)) return fallback;
  const parsed = Number.parseInt(text, 10);
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) return fallback;
  return parsed;
}

// The hop count src/server.js hands to `app.set('trust proxy', ...)`. It exists so the limiter can
// key on the real client behind a proxy, and deliberately does not gate HSTS: an operator running
// a plaintext reverse proxy may set hops for keying alone, which must not assert TLS over cleartext.
function readTrustProxyHops(raw) {
  return readIntegerSetting(raw, DEFAULT_TRUST_PROXY_HOPS, 0, MAX_TRUST_PROXY_HOPS);
}

// The allowlist is a comma-separated list of exact origins, trimmed and with empty entries and the
// `*` wildcard token dropped, so an unset, empty, trailing-comma or wildcard value permits no
// cross-origin origin rather than every one. `*` is dropped rather than passed through because it
// is not an origin but the token a browser reads as allow-every-origin, so an entry meant to match
// no origin would otherwise become a readable-by-any-origin grant; the orders service drops it for
// the same reason, which is what makes one value mean one thing on both services. Matching is a
// plain string comparison: no wildcard, no substring or suffix match and no case folding, which is
// what keeps an origin such as https://app.example.evil.test out.
function parseAllowedOrigins(raw) {
  const origins = [];
  if (typeof raw !== 'string') return origins;
  for (const entry of raw.split(',')) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    // Only the bare token is dropped: https://*.example and *foo are not the wildcard.
    if (trimmed === '*') continue;
    origins.push(trimmed);
  }
  return origins;
}

// Strict-Transport-Security is an assertion about the transport, so it is emitted only when the
// operator declares that this process is reachable over TLS — served in-process by src/index.js or
// terminated by a proxy in front of it. A browser that stores the assertion for a cleartext
// listener will refuse the working URL for the whole max-age, so the switch fails closed: only an
// explicit yes, in one of the four spellings below, reads as TLS, and everything else — an
// unset, switched-off, misspelt or unrecognised value alike — reads as no TLS.
function readTlsEnabled(raw) {
  if (typeof raw !== 'string') return false;
  const value = raw.trim().toLowerCase();
  return value === '1' || value === 'true' || value === 'yes' || value === 'on';
}

const allowedOrigins = parseAllowedOrigins(process.env.CORS_ALLOWED_ORIGINS);
const trustProxyHops = readTrustProxyHops(process.env.TRUST_PROXY_HOPS);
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
      // that may be serving cleartext. Every other directive is left as the package ships it, so
      // the policy stays current when helmet is upgraded; the HTML page Express's final handler
      // writes for a malformed or oversized body carries that handler's own `default-src 'none'`
      // rather than this policy, so nothing here is what protects that page.
      directives: { upgradeInsecureRequests: null },
    },
    // helmet's default HSTS is on, which would assert TLS on a cleartext listener, so it is
    // disabled outright unless TLS_ENABLED says otherwise; with TLS declared, the one-year value
    // and includeSubDomains are written out here so the assertion this service sends does not
    // depend on the package's defaults.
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
    // The package sets Vary: Origin itself for an origin given as a string or an array, and leaves
    // it off when the option is `*`, so the header is set here for every response: an intermediate
    // cache that stored one origin's allow header must not replay it to another origin, whatever
    // the allowlist becomes.
    res.vary('Origin');
    middleware(req, res, next);
  };
}

// A response can carry one caller's shipment record, so it must not be stored by a browser or an
// intermediary cache; no package in the chain sends that instruction, and Express's own weak ETag
// would otherwise leave the response conditionally reusable.
function cacheControl() {
  return function cacheControlMiddleware(req, res, next) {
    res.setHeader('Cache-Control', 'no-store');
    next();
  };
}

// A custom handler replaces the package's own refusal, so the pacing header the package would have
// sent has to be set here.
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
    // A count of 0 is an accepted setting rather than a malformed one: readIntegerSetting admits it
    // so an operator can turn a bound into a closed door, and the limiter then refuses every request
    // on the routes it covers. The package's max-zero check warns about how its own v6 and v7 lines
    // read that value — a version this service does not run — and reports it as a multi-line stack
    // through node_modules that an operator reads as a crash, so that one check is turned off for
    // exactly the zero it describes. Every other check keeps the package's default: the option is
    // left undefined for any other limit, so the window, header, keying and creation-site checks all
    // stay in force.
    validate: limit === 0 ? { limit: false } : undefined,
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
// The instances src/server.js mounts are the ones built at module load below, so a caller that
// builds its own pair must replace them rather than mount a second set: two sets would count the
// same client twice and silently reset the bounds the mounted instances enforce.
function createLimiters() {
  const globalWindowMs = readIntegerSetting(
    process.env.RATE_LIMIT_WINDOW_MS,
    DEFAULT_RATE_LIMIT_WINDOW_MS,
    1,
    MAX_RATE_LIMIT_WINDOW_MS,
  );
  const globalMax = readIntegerSetting(process.env.RATE_LIMIT_MAX, DEFAULT_RATE_LIMIT_MAX, 0);
  const authWindowMs = readIntegerSetting(
    process.env.RATE_LIMIT_AUTH_WINDOW_MS,
    DEFAULT_RATE_LIMIT_AUTH_WINDOW_MS,
    1,
    MAX_RATE_LIMIT_WINDOW_MS,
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
  cacheControl,
  createLimiters,
  globalLimiter,
  authLimiter,
  trustProxyHops,
  readIntegerSetting,
  parseAllowedOrigins,
  readTlsEnabled,
  readTrustProxyHops,
};
