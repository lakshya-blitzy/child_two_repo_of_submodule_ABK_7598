const test = require('node:test');
const assert = require('node:assert/strict');

// Both limiters are constructed when src/security.js is first required, so their settings have to
// be in place before the app is required. `node --test` gives each test file its own process,
// which is what makes configuring the process from inside the file safe. The values sit far above
// this file's request volume: the health assertion must never be answered by a 429 because the
// shell that started the run exported a limiter setting instead of by the response it inspects.
process.env.RATE_LIMIT_WINDOW_MS = '60000';
process.env.RATE_LIMIT_MAX = '100000';
process.env.RATE_LIMIT_AUTH_WINDOW_MS = '60000';
process.env.RATE_LIMIT_AUTH_MAX = '100000';

const app = require('../src/server');

// These tests intentionally focus on the health route and a single validation contract.
// Full workflow coverage is intentionally absent from this fixture.
test('health route responds', async () => {
  const server = app.listen(0);
  const port = server.address().port;
  try {
    const response = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { status: 'ok' });
  } finally {
    server.close();
  }
});
