const test = require('node:test');
const assert = require('node:assert/strict');

const security = require('../src/security');
const {
  securityHeaders,
  corsPolicy,
  createLimiters,
  globalLimiter,
  authLimiter,
  trustProxyHops,
  readIntegerSetting,
  parseAllowedOrigins,
  readTlsEnabled,
  readTrustProxyHops,
} = security;

// Every reader is exercised here as a pure function of its raw value, so this file sets no
// environment of its own and configures nothing: what it covers is the rules a setting is read by —
// the whole-number and range test behind every numeric control, the explicit vocabulary behind the
// TLS switch, and the exact-origin allowlist — together with the one path the HTTP suites cannot
// reach, the proxy-fronted deployment where the hop count decides whether a caller-supplied
// X-Forwarded-For is trusted at all.

test('resolves the proxy hop count, falling back to 0 for a malformed or out-of-range value', () => {
  // Behind a proxy the count is the operator's assertion that this many hops append to
  // X-Forwarded-For, so a count the operator could not have meant leaves the socket peer in charge.
  assert.equal(readTrustProxyHops('2'), 2);
  assert.equal(readTrustProxyHops('0'), 0);
  assert.equal(readTrustProxyHops(' 3 '), 3);
  for (const raw of [undefined, '', 'abc', '-1', '1e21', '2.5', '11', '5x']) {
    assert.equal(readTrustProxyHops(raw), 0, `expected ${String(raw)} to fall back to 0`);
  }
});

test('accepts a whole-number setting only inside its range', () => {
  const window = (raw) => readIntegerSetting(raw, 60_000, 1, 2_147_483_647);
  assert.equal(window('60000'), 60_000);
  // The largest window the limiter's in-memory store accepts is kept, and a longer one falls back
  // rather than configuring a window the store could not sweep.
  assert.equal(window('2147483647'), 2_147_483_647);
  assert.equal(window('2592000000'), 60_000);
  // A count may be zero — an operator's deliberate refusal of everything — but a window may not.
  assert.equal(readIntegerSetting('0', 1_000, 0), 0);
  assert.equal(readIntegerSetting('0', 60_000, 1), 60_000);
  // Only a whole decimal number is a setting: the leading digits of each of these would otherwise
  // be read as the value and configure a limit nobody intended.
  for (const raw of ['0x10', '1_000', '1,000', '1e3', '1000abc']) {
    assert.equal(readIntegerSetting(raw, 1_000, 0), 1_000, `expected ${raw} to fall back`);
  }
  // Surrounding whitespace belongs to the environment rather than the value; a sign does not.
  assert.equal(readIntegerSetting(' 1000 ', 1_000, 0), 1_000);
  assert.equal(readIntegerSetting('-5', 1_000, 0), 1_000);
});

test('reads the TLS declaration from an explicit true vocabulary only', () => {
  // Strict-Transport-Security asserts a transport, so only an explicit yes may enable it: every
  // other spelling, a misspelt or unrecognised one included, leaves a cleartext listener asserting
  // nothing a browser would then hold it to.
  for (const raw of ['1', 'true', 'TRUE', ' yes ', 'on']) {
    assert.equal(readTlsEnabled(raw), true, `expected ${raw} to read as TLS`);
  }
  for (const raw of [undefined, '', '0', 'false', 'off', 'no', 'disable', 'n', '2', 'maybe']) {
    assert.equal(readTlsEnabled(raw), false, `expected ${String(raw)} to read as no TLS`);
  }
});

test('parses the allowlist into trimmed exact origins', () => {
  // Empty entries are dropped rather than turned into an origin, so a trailing or doubled comma
  // cannot widen the allowlist, and an unset value permits no cross-origin origin at all.
  assert.deepEqual(parseAllowedOrigins('https://a.example, ,https://b.example,'), [
    'https://a.example',
    'https://b.example',
  ]);
  assert.deepEqual(parseAllowedOrigins(undefined), []);
  // `*` is the token a browser reads as allow-every-origin rather than an origin to match, so it is
  // dropped too: kept, it would turn an allowlist entry into a wildcard grant. Only the bare token
  // goes — a wildcard-looking host is still a plain origin compared as written.
  assert.deepEqual(parseAllowedOrigins('*'), []);
  assert.deepEqual(parseAllowedOrigins('https://a.example,*, https://b.example'), [
    'https://a.example',
    'https://b.example',
  ]);
  assert.deepEqual(parseAllowedOrigins('*foo,https://*.example'), ['*foo', 'https://*.example']);
});

test('exports the readers the controls are configured by', () => {
  // The readers are public surface because the proxy-fronted path is exercised only here, against
  // the resolver, so an export dropped from this module would take that exercise with it.
  for (const reader of [readIntegerSetting, parseAllowedOrigins, readTlsEnabled, readTrustProxyHops]) {
    assert.equal(typeof reader, 'function');
  }
  for (const control of [securityHeaders, corsPolicy, createLimiters, globalLimiter, authLimiter]) {
    assert.equal(typeof control, 'function');
  }
  assert.equal(typeof trustProxyHops, 'number');
  // tlsEnabled stays module-private: securityHeaders() is its only consumer, and a second public
  // spelling of the switch would invite a caller to gate HSTS on something other than the setting.
  assert.equal(Object.hasOwn(security, 'tlsEnabled'), false);
});
