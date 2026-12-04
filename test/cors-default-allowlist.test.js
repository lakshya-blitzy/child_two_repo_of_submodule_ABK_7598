const test = require('node:test');
const assert = require('node:assert/strict');

const PLAUSIBLE_ORIGIN = 'https://app.example';

// The configuration every deployment starts from: no CORS_ALLOWED_ORIGINS at all, under which the
// documented behaviour is that no cross-origin origin is permitted. src/security.js reads the
// allowlist once, when it is first required, so that configuration can only be loaded by a process
// started without the variable — which is why it has this file to itself rather than a case in
// test/security-headers.test.js, whose process configures a non-empty allowlist. `node --test`
// gives each test file its own process, which is what makes the empty default reachable at all.
delete process.env.CORS_ALLOWED_ORIGINS;
// The other settings that follow — TLS_ENABLED and the four RATE_LIMIT_* limits — are stated here
// too: test/security-headers.test.js states the same ones for the same reasons, and each file states
// them for itself because src/security.js reads them once, when it is first required. The transport
// is removed because Strict-Transport-Security is gated on it and this listener serves cleartext.
delete process.env.TLS_ENABLED;
// Both limiters are constructed at module load, so their settings are in place before the app is
// required too. They sit far above this file's request volume: a header assertion must never be
// answered by a 429 instead of the response whose headers it inspects. The limiter behaviour itself
// belongs to test/rate-limit.test.js.
process.env.RATE_LIMIT_WINDOW_MS = '60000';
process.env.RATE_LIMIT_MAX = '100000';
process.env.RATE_LIMIT_AUTH_WINDOW_MS = '60000';
process.env.RATE_LIMIT_AUTH_MAX = '100000';

const app = require('../src/server');

// A request that outlives its bound fails the case rather than hanging the run.
const REQUEST_TIMEOUT_MS = 5000;

// Same harness as test/security-headers.test.js: the exported app is driven in-process on an
// ephemeral port and the listener is released in a finally.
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

test('permits no cross-origin origin while the allowlist is empty', async () => {
  await withServer(async (baseUrl) => {
    // A plausible origin is offered on both shapes. An empty list cannot satisfy any caller, and the
    // regression this case exists for is a list that quietly becomes wildcard or reflective: either
    // would answer this origin with a grant it was never configured to receive.
    const healthy = await request(`${baseUrl}/health`, { headers: { origin: PLAUSIBLE_ORIGIN } });
    assert.equal(healthy.status, 200);
    assert.deepEqual(await healthy.json(), { status: 'ok' });
    assert.equal(healthy.headers.get('access-control-allow-origin'), null);
    // This service mints no cookie and keeps no session, so a credentials grant would only let a
    // browser attach one the service never issued or validated.
    assert.equal(healthy.headers.get('access-control-allow-credentials'), null);
    assert.match(healthy.headers.get('vary') ?? '', /origin/i);

    // The preflight is still answered, and differs only in the grant that is missing: the methods,
    // headers and max-age members are emitted for any origin. What must hold is that an empty
    // allowlist stays empty — neither a wildcard nor an echo of the origin that asked.
    const preflight = await request(`${baseUrl}/health`, {
      method: 'OPTIONS',
      headers: {
        origin: PLAUSIBLE_ORIGIN,
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'content-type',
      },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), null);
    assert.equal(preflight.headers.get('access-control-allow-credentials'), null);
    const allowedMethods = commaSeparatedSet(
      preflight.headers.get('access-control-allow-methods'),
      (entry) => entry.toUpperCase(),
    );
    assert.ok(allowedMethods.has('GET'), 'preflight does not allow GET');
    assert.ok(allowedMethods.has('POST'), 'preflight does not allow POST');
    const allowedHeaders = commaSeparatedSet(
      preflight.headers.get('access-control-allow-headers'),
      (entry) => entry.toLowerCase(),
    );
    for (const header of ['content-type', 'authorization']) {
      assert.ok(allowedHeaders.has(header), `preflight does not allow the ${header} header`);
    }
    assert.equal(preflight.headers.get('access-control-max-age'), '600');
    assert.match(preflight.headers.get('vary') ?? '', /origin/i);
  });
});
