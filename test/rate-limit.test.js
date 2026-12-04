const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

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
// Strict-Transport-Security is gated on TLS_ENABLED and the refusal assertions below require it
// absent because this listener serves cleartext, so that premise is enforced here rather than
// inherited from the shell that started the run: an ambient value must not decide the outcome.
delete process.env.TLS_ENABLED;

const app = require('../src/server');

const TOKEN_A = 'token-a';
// Syntactically valid but never issued: creation ids come from crypto.randomUUID, so only the shape
// can be known and this value stands in for an identifier that does not exist.
const MISSING_ID = 'SHP-00000000-0000-4000-8000-000000000000';
const NOT_FOUND = { error: 'shipment not found' };
const TOO_MANY_REQUESTS = { error: 'too many requests' };
// The second source address the keying step is driven from. Every address in 127.0.0.0/8 is local on
// this host, so a listener on 127.0.0.1 accepts a connection whose source is 127.0.0.2 and reports it
// as a client address distinct from the one the rest of the sequence comes from.
const SECOND_CLIENT_ADDRESS = '127.0.0.2';

// The values helmet's defaults send. Each test file in this suite is standalone and imports only Node
// built-ins, so the set is declared here rather than imported. test/security-headers.test.js owns the
// authoritative per-directive assertions on the policy; what this file needs is the set's presence on
// the refusal path, which is the property the middleware order in src/server.js exists to give.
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
};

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

// fetch cannot choose the source address of the connection, so the step that shows the counter is
// keyed per client address is issued over node:http, which can. The response is wrapped in a real
// Response so the assertions below read it exactly as they read a fetch response, and the request is
// bounded by the same five-second deadline the fetches carry.
function getFromAddress(port, path, localAddress) {
  return new Promise((resolve, reject) => {
    const request = http.get(
      { host: '127.0.0.1', port, path, localAddress, agent: false, timeout: 5000 },
      (response) => {
        const chunks = [];
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('error', reject);
        response.on('end', () =>
          resolve(
            new Response(Buffer.concat(chunks), {
              status: response.statusCode,
              headers: response.headers,
            }),
          ),
        );
      },
    );
    request.on('timeout', () =>
      request.destroy(new Error(`${path} from ${localAddress} did not answer within 5 s`)),
    );
    request.on('error', reject);
  });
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
// members are deliberately not parsed, and no remaining-token count or reset time is asserted. The
// refusal is also the response whose header set the mount order exists to protect — the header
// middleware is outermost in src/server.js — so the whole set is asserted here: with the limiter
// ahead of it a throttled client would lose the policy, X-Content-Type-Options and the rest.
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
  for (const [name, value] of Object.entries(EXPECTED_HEADERS)) {
    assert.equal(response.headers.get(name), value, `${label}: ${name}`);
  }
  assert.equal(response.headers.get('x-powered-by'), null, `${label}: framework identity is exposed`);
  // This listener serves cleartext and Strict-Transport-Security is gated on TLS_ENABLED, so the
  // absence of a transport assertion is part of the set the refusal has to carry.
  assert.equal(
    response.headers.get('strict-transport-security'),
    null,
    `${label}: Strict-Transport-Security asserted over a plaintext listener`,
  );
  const policy = response.headers.get('content-security-policy');
  assert.notEqual(policy, null, `${label}: Content-Security-Policy is absent`);
  assert.match(
    policy,
    /default-src 'self'/,
    `${label}: Content-Security-Policy lacks default-src 'self'`,
  );
}

// One test holds the whole sequence. Steps 1 to 6 all come from 127.0.0.1, and both limiters key on
// the client address, so those requests draw from the same two budgets and their arithmetic only
// holds when the order is fixed and each request is awaited before the next one starts:
//
//   global budget           5 requests per 60 s window, drawn by every request from that address
//   credential-route budget 2 requests per 60 s window, drawn only by the three shipment routes
//
// and a limiter with limit N serves exactly N requests and refuses N+1. Step 7 repeats a request from
// a second local address while 127.0.0.1's global budget is spent, so its arithmetic is that
// address's own: a whole budget of 5, of which it spends one.
test('bounds request volume per client address and trips earlier on the credential route', async () => {
  await withServer(async (baseUrl) => {
    // The step issued over node:http addresses the listener itself, so the port is taken from the base
    // URL this harness reports rather than from a second source of truth.
    const { port } = new URL(baseUrl);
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

    // Step 7 repeats the refused request from a second client address before that address has been
    // seen at all. It is served with its own RateLimit budget, so the counter is keyed on the client
    // address rather than on the process: a limiter that counted every caller together would have
    // answered 429 here too, and nothing above would have shown it. No proxy is declared in this
    // process, so the key is the socket peer, which is the address the connection is opened from.
    const secondClient = await getFromAddress(port, '/health', SECOND_CLIENT_ADDRESS);
    assert.equal(secondClient.status, 200, 'step 7 second client address');
    assert.deepEqual(await secondClient.json(), { status: 'ok' }, 'step 7 second client address');
    assertRateLimitHeader(secondClient, 'step 7 second client address');
  });
});
