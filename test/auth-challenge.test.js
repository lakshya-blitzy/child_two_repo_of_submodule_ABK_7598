const test = require('node:test');
const assert = require('node:assert/strict');
const app = require('../src/server');

// The caller registry is read from the process environment per request rather than at import,
// so assigning it here configures the app that has already been required. Both tokens are
// test-only values.
process.env.WAREHOUSE_API_KEYS = 'warehouse-a:token-a,warehouse-b:token-b';

const TOKEN_A = 'token-a';
const UNAUTHORIZED = { error: 'unauthorized' };
// RFC 9110 §15.5.2 requires at least one challenge on a 401, and the service offers the one
// scheme it accepts.
const CHALLENGE = 'Bearer';

function auth(token) {
  return { authorization: `Bearer ${token}` };
}

// Same harness as test/security.test.js: the exported app is driven in-process on an ephemeral
// port and the listener is released in a finally.
async function withServer(body) {
  const server = app.listen(0);
  const { port } = server.address();
  try {
    return await body(`http://127.0.0.1:${port}`);
  } finally {
    server.close();
  }
}

let skuSequence = 0;

// The app is required once, so the stores are module-level and shared by every test in this
// file: each test seeds its own SKU and creates its own shipment. Seeding needs no credential
// because POST /inventory is deliberately left anonymous.
async function createShipment(baseUrl) {
  const sku = `SKU-${process.pid}-${(skuSequence += 1)}`;
  const seeded = await fetch(`${baseUrl}/inventory`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sku, name: `Item ${sku}`, quantity: 5 }),
  });
  assert.equal(seeded.status, 201);

  const response = await fetch(`${baseUrl}/shipments`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...auth(TOKEN_A) },
    body: JSON.stringify({ sku, quantity: 1, destination: 'Dock 4' }),
  });
  assert.equal(response.status, 201);
  const shipment = await response.json();
  assert.equal(shipment.sku, sku);
  return shipment;
}

// The two refusal exits of the authenticate middleware: the header is not a well-formed
// credential at all, and the header is well formed but matches no registry entry. Both must
// carry the same challenge, because the challenge is what tells a client how to retry.
const REFUSALS = [
  ['an absent Authorization header', {}],
  ['an unmatched token', auth('nope')],
];

const PROTECTED_ROUTES = [
  {
    label: 'POST /shipments',
    send: (baseUrl, shipment, headers) =>
      fetch(`${baseUrl}/shipments`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify({ sku: shipment.sku, quantity: 1, destination: 'Dock 4' }),
      }),
  },
  {
    label: 'GET /shipments/:id',
    send: (baseUrl, shipment, headers) =>
      fetch(`${baseUrl}/shipments/${shipment.id}`, { headers }),
  },
  {
    label: 'POST /shipments/:id/dispatch',
    send: (baseUrl, shipment, headers) =>
      fetch(`${baseUrl}/shipments/${shipment.id}/dispatch`, { method: 'POST', headers }),
  },
];

for (const route of PROTECTED_ROUTES) {
  for (const [refusal, headers] of REFUSALS) {
    test(`${route.label} challenges a caller refused for ${refusal}`, async () => {
      await withServer(async (baseUrl) => {
        // The shipment exists and belongs to caller A, so the refusal provably comes from the
        // credential check rather than from a record that is missing.
        const shipment = await createShipment(baseUrl);
        const response = await route.send(baseUrl, shipment, headers);
        assert.equal(response.status, 401);
        assert.equal(response.headers.get('www-authenticate'), CHALLENGE);
        assert.match(response.headers.get('content-type') || '', /^application\/json/);
        assert.deepEqual(await response.json(), UNAUTHORIZED);
      });
    });
  }
}

test('the owner read carries no challenge header', async () => {
  await withServer(async (baseUrl) => {
    const shipment = await createShipment(baseUrl);
    // The challenge is confined to refusals: an accepted request must not announce the scheme.
    const response = await fetch(`${baseUrl}/shipments/${shipment.id}`, { headers: auth(TOKEN_A) });
    assert.equal(response.status, 200);
    assert.equal(response.headers.has('www-authenticate'), false);
    assert.equal((await response.json()).id, shipment.id);
  });
});
