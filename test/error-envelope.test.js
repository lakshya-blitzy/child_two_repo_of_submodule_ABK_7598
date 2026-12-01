const test = require('node:test');
const assert = require('node:assert/strict');
const app = require('../src/server');

// The caller registry is read from the process environment per request rather than at import, so
// assigning it here configures the app that has already been required. Both tokens are test-only.
process.env.WAREHOUSE_API_KEYS = 'warehouse-a:token-a,warehouse-b:token-b';

const TOKEN_A = 'token-a';
const INVALID_BODY = { error: 'invalid request body' };
const TOO_LARGE = { error: 'request body too large' };
// Anything on this list is internals a caller can act on: a stack frame, a dependency path, a
// deployment path, an HTML page or a framework error name.
const INTERNALS = ['at ', 'node_modules', '/var/', '<html', 'SyntaxError', '.js:'];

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

function postJson(baseUrl, path, body, headers = {}) {
  return fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body,
  });
}

// The envelope has to hold on the wire, so the raw text is read once and both the parsed body and
// the bytes behind it are asserted.
async function assertEnvelope(response, label, status, expected) {
  const text = await response.text();
  assert.equal(response.status, status, label);
  assert.match(response.headers.get('content-type'), /^application\/json; charset=utf-8$/, label);
  assert.deepEqual(JSON.parse(text), expected, label);
  for (const marker of INTERNALS) {
    assert.equal(text.includes(marker), false, `${label}: response discloses ${marker}`);
  }
}

test('E1 answers a body the parser rejects with the error envelope instead of an HTML stack', async () => {
  await withServer(async (baseUrl) => {
    // The cases differ only in the route, the body and the credential, so they share one table.
    // The parser runs before the route credential check (AAP 0.6.6), so the authenticated row
    // proves the envelope does not depend on who is calling.
    const cases = [
      ['shipments, no credential', '/shipments', '{bad json', {}],
      ['shipments, valid credential', '/shipments', '{bad json', { authorization: `Bearer ${TOKEN_A}` }],
      ['shipments, scalar body', '/shipments', '5', { authorization: `Bearer ${TOKEN_A}` }],
      ['inventory, truncated body', '/inventory', '{"sku":', {}],
    ];
    for (const [label, path, body, headers] of cases) {
      const response = await postJson(baseUrl, path, body, headers);
      await assertEnvelope(response, label, 400, INVALID_BODY);
    }
  });
});

test('E2 answers a body over the parser limit with the error envelope instead of an HTML stack', async () => {
  await withServer(async (baseUrl) => {
    // 110000 bytes is past the parser's 100 kb limit, and the padding sits in a field the handler
    // never reads, so the request fails in the parser and nowhere else.
    const oversized = JSON.stringify({ sku: 'SKU-OVERSIZED', quantity: 1, destination: 'D'.repeat(110000) });
    assert.ok(oversized.length > 100 * 1024);
    const response = await postJson(baseUrl, '/shipments', oversized, { authorization: `Bearer ${TOKEN_A}` });
    await assertEnvelope(response, 'oversized body', 413, TOO_LARGE);
  });
});

test('E3 leaves the public routes working after a rejected body', async () => {
  await withServer(async (baseUrl) => {
    await postJson(baseUrl, '/shipments', '{bad json');

    const health = await fetch(`${baseUrl}/health`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { status: 'ok' });

    // The unauthenticated inventory route the refused request may have targeted still answers, so
    // the rejection was served by the handler rather than left in a broken middleware chain.
    const sku = `SKU-${process.pid}-E3`;
    const seeded = await postJson(baseUrl, '/inventory', JSON.stringify({ sku, name: `Item ${sku}`, quantity: 3 }));
    assert.equal(seeded.status, 201);
    assert.deepEqual(await seeded.json(), { sku, name: `Item ${sku}`, quantity: 3, reorderLevel: 5 });
  });
});
