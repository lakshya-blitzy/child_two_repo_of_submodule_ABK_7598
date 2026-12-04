const test = require('node:test');
const assert = require('node:assert/strict');

// Both limiter instances are built once, when ../src/security is loaded on the way to ../src/server,
// so every value below has to be assigned before that require runs. node --test gives each test file
// its own process, which is what makes these deliberately low bounds safe here and inert in the
// sibling files. The caller registry is re-parsed per request and would also work after the require,
// but it is set here with the rest so the whole configuration this file depends on sits in one place.
process.env.RATE_LIMIT_WINDOW_MS = '60000';
process.env.RATE_LIMIT_MAX = '5';
process.env.RATE_LIMIT_AUTH_WINDOW_MS = '60000';
process.env.RATE_LIMIT_AUTH_MAX = '2';
process.env.WAREHOUSE_API_KEYS = 'warehouse-a:token-a,warehouse-b:token-b';

const app = require('../src/server');

const TOKEN_A = 'token-a';
// Syntactically valid but never issued: creation ids come from crypto.randomUUID, so only the shape
// can be known and this value stands in for an identifier that does not exist.
const MISSING_ID = 'SHP-00000000-0000-4000-8000-000000000000';
const NOT_FOUND = { error: 'shipment not found' };
const TOO_MANY_REQUESTS = { error: 'too many requests' };

function auth(token) {
  return { authorization: `Bearer ${token}` };
}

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

function get(baseUrl, path, headers = {}) {
  return fetch(`${baseUrl}${path}`, { headers, signal: AbortSignal.timeout(5000) });
}

// The pacing members let a well-behaved client slow down before it is refused, so every response
// that passed through a limiter carries RateLimit. Only presence and non-emptiness are asserted:
// two limiters can contribute to one response, and the combined value's formatting is the
// library's business rather than this service's contract.
function assertRateLimitHeader(response, label) {
  const value = response.headers.get('ratelimit');
  assert.notEqual(value, null, `${label}: no ratelimit header`);
  assert.notEqual(value.trim(), '', `${label}: empty ratelimit header`);
}

// What a throttled client needs in order to pace itself: Retry-After as a non-negative whole number
// of seconds, plus the draft-8 RateLimit and RateLimit-Policy members. The internal fields of those
// members are deliberately not parsed, and no remaining-token count or reset time is asserted.
function assertThrottled(response, label) {
  assert.equal(response.status, 429, label);
  const retryAfter = response.headers.get('retry-after');
  assert.notEqual(retryAfter, null, `${label}: no retry-after header`);
  const seconds = Number(retryAfter);
  assert.equal(Number.isInteger(seconds), true, `${label}: retry-after is not a whole number`);
  assert.equal(seconds >= 0, true, `${label}: retry-after is negative`);
  for (const name of ['ratelimit', 'ratelimit-policy']) {
    const value = response.headers.get(name);
    assert.notEqual(value, null, `${label}: no ${name} header`);
    assert.notEqual(value.trim(), '', `${label}: empty ${name} header`);
  }
}

// One test holds the whole sequence. Both limiters key on the same client address inside this
// process, so every request here draws from the same two budgets and their arithmetic only holds
// when the order is fixed and each request is awaited before the next one starts:
//
//   global budget         5 requests per 60 s window, drawn by every request
//   credential-route budget 2 requests per 60 s window, drawn only by the three shipment routes
//
// and a limiter with limit N serves exactly N requests and refuses N+1.
test('bounds request volume per client address and trips earlier on the credential route', async () => {
  await withServer(async (baseUrl) => {
    const shipmentPath = `/shipments/${MISSING_ID}`;

    // Steps 1 and 2 spend the credential-route budget of 2 while the global budget is only at 2 of 5.
    for (const step of [1, 2]) {
      const response = await get(baseUrl, shipmentPath, auth(TOKEN_A));
      assert.equal(response.status, 404, `step ${step}`);
      assert.deepEqual(await response.json(), NOT_FOUND, `step ${step}`);
      assertRateLimitHeader(response, `step ${step}`);
    }

    // Step 3: the third credential-route request is refused while two global tokens are still
    // unspent, so the refusal comes from the tighter limiter in front of the credential check.
    // Global 3/5, credential route 3 -> over its limit of 2.
    const authThrottled = await get(baseUrl, shipmentPath, auth(TOKEN_A));
    assertThrottled(authThrottled, 'step 3 credential route');
    assert.deepEqual(await authThrottled.json(), TOO_MANY_REQUESTS, 'step 3');

    // Step 4 is the proof that matters: a route outside the credential limiter is served by the very
    // next request, so step 3's refusal was the credential-route limiter and not the global budget.
    // Global 4/5.
    const servedAfterAuthRefusal = await get(baseUrl, '/health');
    assert.equal(servedAfterAuthRefusal.status, 200);
    assert.deepEqual(await servedAfterAuthRefusal.json(), { status: 'ok' });
    assertRateLimitHeader(servedAfterAuthRefusal, 'step 4');

    // Step 5 is the last request the configured maximum admits, so the bound is honoured exactly
    // rather than one short of it. Global 5/5.
    const lastAdmitted = await get(baseUrl, '/health');
    assert.equal(lastAdmitted.status, 200);
    assert.deepEqual(await lastAdmitted.json(), { status: 'ok' });
    assertRateLimitHeader(lastAdmitted, 'step 5');

    // Step 6 is the limit-plus-one request: refused once the maximum has been served. Global 6 -> over.
    const globalThrottled = await get(baseUrl, '/health');
    assertThrottled(globalThrottled, 'step 6 global');
    assert.deepEqual(await globalThrottled.json(), TOO_MANY_REQUESTS, 'step 6');
  });
});
