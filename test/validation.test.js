const test = require('node:test');
const assert = require('node:assert/strict');

// The limiters are built once, when ../src/server (through ./security) is loaded, so these generous
// values have to be in place before the require: this file issues dozens of requests and none of
// them may be throttled. The caller registry is re-parsed per request, so assigning it here is
// tidiness rather than necessity. Both tokens are test-only values.
process.env.RATE_LIMIT_WINDOW_MS = '60000';
process.env.RATE_LIMIT_MAX = '100000';
process.env.RATE_LIMIT_AUTH_WINDOW_MS = '60000';
process.env.RATE_LIMIT_AUTH_MAX = '100000';
process.env.WAREHOUSE_API_KEYS = 'warehouse-a:token-a,warehouse-b:token-b';

const app = require('../src/server');

const TOKEN_A = 'token-a';
// Syntactically valid but never issued: shipment ids come from crypto.randomUUID, so this value
// stands in for an identifier that cannot exist.
const MISSING_ID = 'SHP-00000000-0000-4000-8000-000000000000';
// Every refusal of this service is a single-member JSON envelope, and each route owns its message,
// so the expected body of each refusal is declared once here and compared by exact identity.
const NOT_FOUND = { error: 'shipment not found' };
const SKU_NOT_FOUND = { error: 'sku not found' };
const INVALID_INVENTORY = { error: 'invalid inventory payload' };
const INVALID_SHIPMENT = { error: 'invalid shipment payload' };
const INVALID_DISPATCH = { error: 'invalid dispatch payload' };
const QUANTITY_NOT_POSITIVE = { error: 'quantity must be positive' };
const DUPLICATE_SKU = { error: 'duplicate sku' };
const INSUFFICIENT_INVENTORY = { error: 'insufficient inventory' };
// No 401 assertion lives in this file: the credential and ownership contract is test/security.test.js's
// to assert, and a valid credential is obtained here only to reach a body-accepting handler.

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

let skuSequence = 0;

// The app is required once, so the inventory and shipment stores are module-level and shared by
// every test in this file: each test seeds its own SKU and creates its own shipment, so no test
// depends on a record another one created. POST /inventory needs no credential because that route
// is deliberately anonymous.
function uniq() {
  skuSequence += 1;
  return `SKU-${process.pid}-${skuSequence}`;
}

function postJson(baseUrl, path, body, headers = {}) {
  return fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  });
}

// Returns the stored item as POST /inventory echoed it, so a caller can address the SKU afterwards.
async function seedInventory(baseUrl, quantity = 1) {
  const sku = uniq();
  const response = await postJson(baseUrl, '/inventory', {
    sku,
    name: `Item ${sku}`,
    quantity,
  });
  assert.equal(response.status, 201);
  const item = await response.json();
  assert.equal(item.sku, sku);
  return item;
}

// Seeds enough stock for the shipment, then creates it as the given caller. Seeding uses the same
// quantity, so the shipment is always within stock and its 201 is the only outcome to expect.
async function createShipment(baseUrl, token, quantity = 1) {
  const item = await seedInventory(baseUrl, quantity);
  const response = await postJson(
    baseUrl,
    '/shipments',
    { sku: item.sku, quantity, destination: 'Dock 4' },
    auth(token),
  );
  assert.equal(response.status, 201);
  const shipment = await response.json();
  assert.equal(shipment.sku, item.sku);
  return shipment;
}

test('refuses an invalid inventory payload with the inventory envelope', async () => {
  await withServer(async (baseUrl) => {
    const cases = [
      ['missing sku', { name: 'Widget', quantity: 1 }],
      ['sku over 64 characters', { sku: 's'.repeat(65), name: 'Widget', quantity: 1 }],
      ['name over 200 characters', { sku: uniq(), name: 'n'.repeat(201), quantity: 1 }],
      ['control character in name', { sku: uniq(), name: 'Bad\u0001Name', quantity: 1 }],
      ['non-integer quantity', { sku: uniq(), name: 'Widget', quantity: 1.5 }],
      ['negative quantity', { sku: uniq(), name: 'Widget', quantity: -1 }],
      ['quantity above 1e9', { sku: uniq(), name: 'Widget', quantity: 1000000001 }],
      ['reorderLevel as a string', { sku: uniq(), name: 'Widget', quantity: 1, reorderLevel: '5' }],
      ['reorderLevel negative', { sku: uniq(), name: 'Widget', quantity: 1, reorderLevel: -1 }],
    ];

    for (const [label, body] of cases) {
      const response = await postJson(baseUrl, '/inventory', body);
      assert.equal(response.status, 400, label);
      assert.deepEqual(await response.json(), INVALID_INVENTORY, label);
    }

    // The bounds have to refuse the invalid without refusing the extreme-but-valid, so each limit is
    // exercised from both sides and the accepted body is compared in full: a handler that quietly
    // changed the echoed fields, or dropped the reorderLevel default, is caught here.
    const longestSku = 's'.repeat(64);
    const longestSkuResponse = await postJson(baseUrl, '/inventory', {
      sku: longestSku,
      name: 'Widget',
      quantity: 1,
    });
    assert.equal(longestSkuResponse.status, 201);
    assert.deepEqual(await longestSkuResponse.json(), {
      sku: longestSku,
      name: 'Widget',
      quantity: 1,
      reorderLevel: 5,
    });

    const longestNameSku = uniq();
    const longestName = 'n'.repeat(200);
    const longestNameResponse = await postJson(baseUrl, '/inventory', {
      sku: longestNameSku,
      name: longestName,
      quantity: 1,
    });
    assert.equal(longestNameResponse.status, 201);
    assert.deepEqual(await longestNameResponse.json(), {
      sku: longestNameSku,
      name: longestName,
      quantity: 1,
      reorderLevel: 5,
    });

    // Zero stock is a real state the service has always accepted, so the lower bound is inclusive.
    const emptyStockSku = uniq();
    const emptyStockResponse = await postJson(baseUrl, '/inventory', {
      sku: emptyStockSku,
      name: 'Widget',
      quantity: 0,
    });
    assert.equal(emptyStockResponse.status, 201);
    assert.deepEqual(await emptyStockResponse.json(), {
      sku: emptyStockSku,
      name: 'Widget',
      quantity: 0,
      reorderLevel: 5,
    });
  });
});

test('refuses an invalid shipment destination with the shipment envelope', async () => {
  await withServer(async (baseUrl) => {
    // Refusals happen before the stock check and the decrement, so all cases can share one seeded
    // SKU without leaving it short of stock for the next case.
    const item = await seedInventory(baseUrl, 10);
    const cases = [
      ['destination missing', { sku: item.sku, quantity: 1 }],
      ['destination an object', { sku: item.sku, quantity: 1, destination: { dock: 4 } }],
      [
        'destination over 200 characters',
        { sku: item.sku, quantity: 1, destination: 'd'.repeat(201) },
      ],
    ];

    for (const [label, body] of cases) {
      const response = await postJson(baseUrl, '/shipments', body, auth(TOKEN_A));
      assert.equal(response.status, 400, label);
      assert.deepEqual(await response.json(), INVALID_SHIPMENT, label);
    }

    // The 400 above is a bound being exceeded, not the field being rejected on sight: the same
    // request one character shorter is created, and the destination is stored and echoed in full.
    const longestDestination = 'd'.repeat(200);
    const accepted = await postJson(
      baseUrl,
      '/shipments',
      { sku: item.sku, quantity: 1, destination: longestDestination },
      auth(TOKEN_A),
    );
    assert.equal(accepted.status, 201);
    const shipment = await accepted.json();
    assert.equal(shipment.destination, longestDestination);
    assert.equal(shipment.status, 'created');
  });
});

test('answers 404 for an over-long shipment sku before the payload is validated', async () => {
  await withServer(async (baseUrl) => {
    const overLongSku = 's'.repeat(65);

    // No SKU longer than 64 characters can exist in inventory, because the intake route refuses to
    // store one, so the lookup below cannot succeed by construction.
    const seeded = await postJson(baseUrl, '/inventory', {
      sku: overLongSku,
      name: 'Widget',
      quantity: 1,
    });
    assert.equal(seeded.status, 400);
    assert.deepEqual(await seeded.json(), INVALID_INVENTORY);

    // The inventory lookup owns this refusal and runs ahead of the payload validator, which is why
    // the shipment validator's own 64-character sku bound can never be reached from this route: an
    // over-long sku is always unknown here. The order is the contract — a malformed request must
    // still learn nothing about which SKUs exist — so the 404 is asserted rather than the 400.
    const response = await postJson(
      baseUrl,
      '/shipments',
      { sku: overLongSku, quantity: 1, destination: 'Dock 4' },
      auth(TOKEN_A),
    );
    assert.equal(response.status, 404);
    assert.deepEqual(await response.json(), SKU_NOT_FOUND);
  });
});

test('answers 404 when a malformed shipment body also names an unknown sku', async () => {
  await withServer(async (baseUrl) => {
    // Both refusals apply to this request: the destination is missing, and the SKU is unknown. The
    // lookup answers first, so a caller cannot use a deliberately malformed body to learn whether a
    // SKU exists.
    const response = await postJson(
      baseUrl,
      '/shipments',
      { sku: `no-such-sku-${uniq()}`, quantity: 1 },
      auth(TOKEN_A),
    );
    assert.equal(response.status, 404);
    assert.deepEqual(await response.json(), SKU_NOT_FOUND);
  });
});

test('refuses an invalid dispatch carrier and admits the longest one it allows', async () => {
  await withServer(async (baseUrl) => {
    const shipment = await createShipment(baseUrl, TOKEN_A);
    const path = `/shipments/${shipment.id}/dispatch`;
    const cases = [
      ['carrier an object', { carrier: { name: 'x' } }],
      ['carrier over 64 characters', { carrier: 'c'.repeat(65) }],
      ['carrier the empty string', { carrier: '' }],
    ];

    for (const [label, body] of cases) {
      const response = await postJson(baseUrl, path, body, auth(TOKEN_A));
      assert.equal(response.status, 400, label);
      assert.deepEqual(await response.json(), INVALID_DISPATCH, label);
    }

    // Each refusal left the record untouched, so the same shipment is still dispatchable and the
    // 64-character carrier — the extreme-but-valid value — is stored and echoed back in full.
    const longestCarrier = 'c'.repeat(64);
    const dispatched = await postJson(baseUrl, path, { carrier: longestCarrier }, auth(TOKEN_A));
    assert.equal(dispatched.status, 200);
    assert.deepEqual(await dispatched.json(), {
      id: shipment.id,
      sku: shipment.sku,
      quantity: shipment.quantity,
      destination: shipment.destination,
      status: 'dispatched',
      carrier: longestCarrier,
    });
  });
});

test('keeps the default carrier when a dispatch carries no body', async () => {
  await withServer(async (baseUrl) => {
    const shipment = await createShipment(baseUrl, TOKEN_A);
    // No content type and no body: the dispatch route has always supplied its own carrier in that
    // case, and the payload validator passes an absent body through rather than inventing a value.
    const response = await fetch(`${baseUrl}/shipments/${shipment.id}/dispatch`, {
      method: 'POST',
      headers: auth(TOKEN_A),
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      id: shipment.id,
      sku: shipment.sku,
      quantity: shipment.quantity,
      destination: shipment.destination,
      status: 'dispatched',
      carrier: 'standard',
    });
  });
});

test('keeps the unknown-identifier refusal of the shipment read', async () => {
  await withServer(async (baseUrl) => {
    // The path parameter is deliberately unconstrained, so an identifier that does not exist is
    // answered by the route's own 404 rather than by a shape check that would disclose the form of
    // a real identifier.
    const response = await fetch(`${baseUrl}/shipments/${MISSING_ID}`, {
      headers: auth(TOKEN_A),
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(response.status, 404);
    assert.deepEqual(await response.json(), NOT_FOUND);
  });
});

test('leaves non-positive shipment quantities to the quantity guard', async () => {
  await withServer(async (baseUrl) => {
    // The handler's own guard, not the payload validator, owns this refusal and its exact body, so
    // a payload that is otherwise well formed — a valid destination included — is refused there.
    const item = await seedInventory(baseUrl, 10);
    for (const quantity of [0, -1]) {
      const response = await postJson(
        baseUrl,
        '/shipments',
        { sku: item.sku, quantity, destination: 'Dock 4' },
        auth(TOKEN_A),
      );
      assert.equal(response.status, 400, `quantity ${quantity}`);
      assert.deepEqual(await response.json(), QUANTITY_NOT_POSITIVE, `quantity ${quantity}`);
    }
  });
});

test('refuses a duplicate sku on inventory intake', async () => {
  await withServer(async (baseUrl) => {
    const item = await seedInventory(baseUrl, 1);
    const response = await postJson(baseUrl, '/inventory', {
      sku: item.sku,
      name: 'Another Widget',
      quantity: 5,
    });
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), DUPLICATE_SKU);
  });
});

test('refuses insufficient inventory without decrementing the stock', async () => {
  await withServer(async (baseUrl) => {
    const item = await seedInventory(baseUrl, 1);
    const response = await postJson(
      baseUrl,
      '/shipments',
      { sku: item.sku, quantity: 2, destination: 'Dock 4' },
      auth(TOKEN_A),
    );
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), INSUFFICIENT_INVENTORY);

    // The decrement is the last step of the handler, so a refused shipment must leave the stock
    // exactly as it was rather than spending it on a record that was never created.
    const inventoryResponse = await fetch(`${baseUrl}/inventory`, {
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(inventoryResponse.status, 200);
    const stored = (await inventoryResponse.json()).find((entry) => entry.sku === item.sku);
    assert.deepEqual(stored, item);
  });
});

test('lets the JSON parser own a malformed body and the validator own an absent one', async () => {
  await withServer(async (baseUrl) => {
    // A body that is not JSON is refused by express.json() itself, whose error handler answers 400
    // with its own HTML page rather than the route's envelope. The parser owns that refusal, so only
    // the status is asserted — and it must be the parser's 400, never a 500.
    const malformed = await fetch(`${baseUrl}/inventory`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: 'not json',
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(malformed.status, 400);
    // The parser's page is HTML, so the body is drained rather than parsed as the route's envelope.
    await malformed.arrayBuffer();

    // A request with no body at all reaches the validator as an empty object, so the validator owns
    // this refusal and answers in the route's own envelope.
    const absent = await fetch(`${baseUrl}/inventory`, {
      method: 'POST',
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(absent.status, 400);
    assert.deepEqual(await absent.json(), INVALID_INVENTORY);
  });
});
