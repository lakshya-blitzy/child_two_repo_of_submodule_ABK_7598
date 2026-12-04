const test = require('node:test');
const assert = require('node:assert/strict');

const ALLOWED_ORIGIN = 'https://app.example';
const DISALLOWED_ORIGIN = 'https://evil.example';
// The SKU the conflict case creates twice, unique to this file so the 409 it asserts is answered by
// this case's own first creation rather than by a record another case left in the store.
const DUPLICATE_SKU = 'SKU-HEADERS-DUPLICATE';

// Every setting the controls are built from is read once, when src/security.js is first required, so
// it has to be in place before the app is required. `node --test` gives each test file its own
// process, which is what makes configuring the process from inside the file safe.
process.env.CORS_ALLOWED_ORIGINS = ALLOWED_ORIGIN;
// Strict-Transport-Security is gated on this declaration and this file asserts its absent direction,
// so TLS is removed explicitly rather than assumed absent from the shell that started the run.
delete process.env.TLS_ENABLED;
// Both limiters are constructed at module load, so these are set here too. They sit far above this
// file's request volume: a header assertion must never be answered by a 429 instead of the response
// whose headers it inspects. The limiter behaviour itself belongs to test/rate-limit.test.js.
process.env.RATE_LIMIT_WINDOW_MS = '60000';
process.env.RATE_LIMIT_MAX = '100000';
process.env.RATE_LIMIT_AUTH_WINDOW_MS = '60000';
process.env.RATE_LIMIT_AUTH_MAX = '100000';

const app = require('../src/server');

// A request that outlives its bound fails the case rather than hanging the run.
const REQUEST_TIMEOUT_MS = 5000;

// The header values every response carries — helmet's defaults, plus the cache directive no package
// in the chain supplies. Each is asserted as a value because the control is that every response
// carries it, not that this service writes it out itself.
const EXPECTED_HEADERS = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'SAMEORIGIN',
  'referrer-policy': 'no-referrer',
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
  'x-permitted-cross-domain-policies': 'none',
  'x-dns-prefetch-control': 'off',
  'x-download-options': 'noopen',
  'origin-agent-cluster': '?1',
  'x-xss-protection': '0',
  'cache-control': 'no-store',
};

// helmet's default directives, minus the one the configuration removes deliberately. The policy is
// asserted directive by directive because the header's spacing and order are not part of what the
// control promises: a byte-for-byte comparison would break on an unrelated helmet patch without any
// security property changing.
const EXPECTED_CSP_DIRECTIVES = [
  "default-src 'self'",
  "base-uri 'self'",
  "font-src 'self' https: data:",
  "form-action 'self'",
  "frame-ancestors 'self'",
  "img-src 'self' data:",
  "object-src 'none'",
  "script-src 'self'",
  "script-src-attr 'none'",
  "style-src 'self' https: 'unsafe-inline'",
];

// Same harness as test/routes.test.js and test/security.test.js: the exported app is driven
// in-process on an ephemeral port and the listener is released in a finally.
async function withServer(body) {
  const server = app.listen(0);
  const { port } = server.address();
  try {
    return await body(`http://127.0.0.1:${port}`);
  } finally {
    server.close();
  }
}

function request(url, options = {}) {
  return fetch(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS), ...options });
}

// Parses a comma-separated header into a comparable set, so an assertion asks which members a list
// holds rather than in which order or spacing the framework happened to write them.
function commaSeparatedSet(value, transform) {
  return new Set(
    (value ?? '')
      .split(',')
      .map((entry) => transform(entry.trim()))
      .filter((entry) => entry !== ''),
  );
}

function contentSecurityPolicy(response, label) {
  const policy = response.headers.get('content-security-policy');
  assert.notEqual(policy, null, `${label}: Content-Security-Policy is absent`);
  return policy
    .split(';')
    .map((directive) => directive.trim())
    .filter((directive) => directive !== '');
}

// The header values every response carries whichever code writes the body: the ten helmet defaults
// other than the policy, the cache directive no package in the chain supplies, no framework
// fingerprint, and no transport assertion on a listener that does not serve TLS. `label` names the
// response under test, so a failure says which shape lost a header.
function assertHeaderSet(response, label) {
  for (const [name, value] of Object.entries(EXPECTED_HEADERS)) {
    assert.equal(response.headers.get(name), value, `${label}: ${name}`);
  }
  assert.equal(response.headers.get('x-powered-by'), null, `${label}: framework identity is exposed`);
  // HSTS is asserted only over a declared TLS transport. The present direction is observed by
  // test/tls.test.js against a real TLS listener; this in-process server serves cleartext.
  assert.equal(
    response.headers.get('strict-transport-security'),
    null,
    `${label}: Strict-Transport-Security is asserted over a plaintext listener`,
  );
}

// The policy helmet delivers on the responses this service shapes itself.
function assertHelmetContentSecurityPolicy(response, label) {
  const directives = contentSecurityPolicy(response, label);
  for (const expected of EXPECTED_CSP_DIRECTIVES) {
    assert.ok(
      directives.includes(expected),
      `${label}: Content-Security-Policy lacks "${expected}" (header: ${directives.join('; ')})`,
    );
  }
  // The one default directive the service drops: it rewrites http:// subresources to https://, which
  // asserts a transport the listener may not be serving.
  assert.equal(
    directives.some((directive) => directive.startsWith('upgrade-insecure-requests')),
    false,
    `${label}: Content-Security-Policy asserts a transport with upgrade-insecure-requests`,
  );
}

test('every response carries the configured security header set', async () => {
  await withServer(async (baseUrl) => {
    // A success proves the set is applied to an ordinary response and that the response is real.
    const healthy = await request(`${baseUrl}/health`);
    assert.equal(healthy.status, 200);
    assert.deepEqual(await healthy.json(), { status: 'ok' });
    assertHeaderSet(healthy, 'GET /health');
    assertHelmetContentSecurityPolicy(healthy, 'GET /health');

    // A body the boundary validator refuses. The header middleware is outermost in the chain, so a
    // 400 produced by a validator carries the whole set; a header that only landed on successes
    // would pass the case above and fail this one.
    const invalid = await request(`${baseUrl}/inventory`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Widget', quantity: 1 }),
    });
    assert.equal(invalid.status, 400);
    assert.deepEqual(await invalid.json(), { error: 'invalid inventory payload' });
    assertHeaderSet(invalid, 'POST /inventory refusal');
    assertHelmetContentSecurityPolicy(invalid, 'POST /inventory refusal');

    // The router's own 404: the one response this service does not write itself, and therefore the
    // one that shows the header set comes from middleware. Express's final handler writes it with a
    // policy of its own — `default-src 'none'`, which is narrower than helmet's and admits no
    // source at all — so the policy is asserted as that exact directive list rather than as the
    // helmet set, and everything else in the set is asserted unchanged. The body is HTML, so only
    // the status and the headers are asserted.
    const missing = await request(`${baseUrl}/no-such-route`);
    assert.equal(missing.status, 404);
    assertHeaderSet(missing, 'GET /no-such-route');
    assert.deepEqual(contentSecurityPolicy(missing, 'GET /no-such-route'), ["default-src 'none'"]);

    // A credential refusal. The limiter in front of the credential check answers nothing itself here —
    // this file's limits are far above its request volume — so the 401 is written by the route's
    // authentication step, and it has to carry the set for the same reason every other refusal does:
    // a caller refused for a missing credential still reads the response through a browser.
    const unauthenticated = await request(`${baseUrl}/shipments`, { method: 'POST' });
    assert.equal(unauthenticated.status, 401);
    assert.deepEqual(await unauthenticated.json(), { error: 'unauthorized' });
    assertHeaderSet(unauthenticated, 'POST /shipments unauthenticated');
    assertHelmetContentSecurityPolicy(unauthenticated, 'POST /shipments unauthenticated');

    // A conflict refusal, which is the deepest refusal the service shapes itself: the duplicate check
    // runs in the handler, after the body parser and the boundary validator, so this is the shape that
    // shows the set reaches the end of the chain rather than only its first middleware. The first
    // request creates the record and the second is the conflict.
    const created = await request(`${baseUrl}/inventory`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sku: DUPLICATE_SKU, name: 'Duplicate Widget', quantity: 1 }),
    });
    assert.equal(created.status, 201);
    const duplicate = await request(`${baseUrl}/inventory`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sku: DUPLICATE_SKU, name: 'Duplicate Widget', quantity: 1 }),
    });
    assert.equal(duplicate.status, 409);
    assert.deepEqual(await duplicate.json(), { error: 'duplicate sku' });
    assertHeaderSet(duplicate, 'POST /inventory duplicate sku');
    assertHelmetContentSecurityPolicy(duplicate, 'POST /inventory duplicate sku');
  });
});

test('grants only the configured origin', async () => {
  await withServer(async (baseUrl) => {
    const allowed = await request(`${baseUrl}/health`, { headers: { origin: ALLOWED_ORIGIN } });
    assert.equal(allowed.status, 200);
    assert.equal(allowed.headers.get('access-control-allow-origin'), ALLOWED_ORIGIN);
    // This service mints no cookie and keeps no session, so a credentials grant would only let a
    // browser attach one the service never issued or validated. The member is absent on every
    // response, granted origin or not.
    assert.equal(
      allowed.headers.get('access-control-allow-credentials'),
      null,
      'allowed origin: the response grants credentials',
    );
    // A cache that stored one origin's answer must not replay it to another, so every response names
    // the header it varied on rather than only the responses that carry a grant.
    assert.match(allowed.headers.get('vary') ?? '', /origin/i);

    const disallowed = await request(`${baseUrl}/health`, { headers: { origin: DISALLOWED_ORIGIN } });
    // CORS is a browser-enforced read restriction, not an access control: the request is still
    // processed and answered. What the caller loses is the grant, without which a browser refuses to
    // hand the response to page script.
    assert.equal(disallowed.status, 200);
    assert.deepEqual(await disallowed.json(), { status: 'ok' });
    assert.equal(disallowed.headers.get('access-control-allow-origin'), null);
    assert.equal(
      disallowed.headers.get('access-control-allow-credentials'),
      null,
      'disallowed origin: the response grants credentials',
    );
    assert.match(disallowed.headers.get('vary') ?? '', /origin/i);
  });
});

test('answers preflight without granting a disallowed origin', async () => {
  await withServer(async (baseUrl) => {
    const preflight = (origin) => ({
      method: 'OPTIONS',
      headers: {
        origin,
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'content-type',
      },
    });

    const allowed = await request(`${baseUrl}/health`, preflight(ALLOWED_ORIGIN));
    assert.equal(allowed.status, 204);
    // The preflight is answered and ended by the origin middleware, below the header middleware, so
    // the set lands on this response too: a browser's preflight is not answered without it.
    assertHeaderSet(allowed, 'OPTIONS preflight, allowed origin');
    assert.equal(allowed.headers.get('access-control-allow-origin'), ALLOWED_ORIGIN);
    assert.equal(
      allowed.headers.get('access-control-allow-credentials'),
      null,
      'OPTIONS preflight, allowed origin: the response grants credentials',
    );
    const allowedMethods = commaSeparatedSet(
      allowed.headers.get('access-control-allow-methods'),
      (entry) => entry.toUpperCase(),
    );
    assert.ok(allowedMethods.has('GET'), 'preflight does not allow GET');
    assert.ok(allowedMethods.has('POST'), 'preflight does not allow POST');
    // Both request headers the service configures, because the option is an explicit array and the
    // middleware emits every member whatever the request asks for. `authorization` is the one the
    // three shipment routes read, so a preflight that stopped offering it would break every browser
    // caller of the only admission-controlled routes in the service.
    const allowedHeaders = commaSeparatedSet(
      allowed.headers.get('access-control-allow-headers'),
      (entry) => entry.toLowerCase(),
    );
    for (const header of ['content-type', 'authorization']) {
      assert.ok(allowedHeaders.has(header), `preflight does not allow the ${header} header`);
    }
    assert.equal(allowed.headers.get('access-control-max-age'), '600');
    assert.match(allowed.headers.get('vary') ?? '', /origin/i);

    // The middleware answers a preflight from an origin outside the allowlist just as it answers an
    // allowed one, and differs only in what it grants: the methods, headers and max-age members are
    // present for any origin, while the allow-origin member — the only one a browser acts on — is
    // left out.
    const disallowed = await request(`${baseUrl}/health`, preflight(DISALLOWED_ORIGIN));
    assert.equal(disallowed.status, 204);
    assert.equal(disallowed.headers.get('access-control-allow-origin'), null);
    assert.equal(
      disallowed.headers.get('access-control-allow-credentials'),
      null,
      'OPTIONS preflight, disallowed origin: the response grants credentials',
    );
    assert.match(disallowed.headers.get('access-control-allow-methods') ?? '', /GET/);
    assert.match(disallowed.headers.get('access-control-allow-headers') ?? '', /content-type/i);
    assert.match(disallowed.headers.get('access-control-allow-headers') ?? '', /authorization/i);
    assert.equal(disallowed.headers.get('access-control-max-age'), '600');
    assert.match(disallowed.headers.get('vary') ?? '', /origin/i);
  });
});
