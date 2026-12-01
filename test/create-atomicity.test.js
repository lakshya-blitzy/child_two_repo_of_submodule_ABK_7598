const { test, mock } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const app = require('../src/server');

// The caller registry is read from the process environment per request rather than at import,
// so assigning it here configures the app that has already been required. Both tokens are
// test-only values.
process.env.WAREHOUSE_API_KEYS = 'warehouse-a:token-a,warehouse-b:token-b';

const TOKEN_A = 'token-a';
const UUID_ID_PATTERN = /^SHP-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

// Same harness as test/routes.test.js: the exported app is driven in-process on an ephemeral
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

function seedInventory(baseUrl, sku, quantity) {
  return fetch(`${baseUrl}/inventory`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sku, name: `Item ${sku}`, quantity }),
  });
}

function createShipment(baseUrl, payload) {
  return fetch(`${baseUrl}/shipments`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN_A}` },
    body: JSON.stringify(payload),
  });
}

async function stockOf(baseUrl, sku) {
  const inventory = await (await fetch(`${baseUrl}/inventory`)).json();
  return inventory.find((item) => item.sku === sku).quantity;
}

// The identifier generator is the only call in the create handler that can throw, and it runs
// before the inventory is decremented: a creation that cannot mint an id must leave the seeded
// stock exactly as it was, and the same creation must then succeed once the generator works.
test('a shipment creation that cannot mint an identifier leaves inventory untouched', async () => {
  await withServer(async (baseUrl) => {
    const sku = `SKU-ATOMIC-${process.pid}`;
    const stock = 5;
    const quantity = 2;
    const payload = { sku, quantity, destination: 'Dock 4' };

    const seeded = await seedInventory(baseUrl, sku, stock);
    assert.equal(seeded.status, 201);

    const generator = mock.method(crypto, 'randomUUID', () => {
      throw new Error('entropy unavailable');
    });
    try {
      const failed = await createShipment(baseUrl, payload);
      assert.ok(failed.status >= 500, `expected a server error, got ${failed.status}`);
      await failed.text();
    } finally {
      // Restored here so that a failing assertion above cannot leave the stub in place for the
      // rest of the file.
      generator.mock.restore();
    }

    assert.equal(await stockOf(baseUrl, sku), stock);

    const created = await createShipment(baseUrl, payload);
    assert.equal(created.status, 201);
    const shipment = await created.json();
    assert.match(shipment.id, UUID_ID_PATTERN);
    assert.equal(shipment.sku, sku);
    assert.equal(await stockOf(baseUrl, sku), stock - quantity);
  });
});
