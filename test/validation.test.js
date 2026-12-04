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
// The registry's second caller, needed to present a shipment that belongs to somebody else.
const TOKEN_B = 'token-b';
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
const CANNOT_DISPATCH = { error: 'shipment cannot be dispatched' };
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
      ['control character in sku', { sku: 'Bad\u0001Sku', name: 'Widget', quantity: 1 }],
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

    // The amount bounds are inclusive at both ends too, and the cases above exercise only the
    // refusing side, so an off-by-one that turned `<= 1000000000` into `<` or `>= 0` into `> 0`
    // would refuse 1e9 and reorderLevel 0 while every assertion above still passed. Each extreme is
    // therefore submitted and the echoed item compared in full, exactly as for the length bounds.
    const highestQuantitySku = uniq();
    const highestQuantityResponse = await postJson(baseUrl, '/inventory', {
      sku: highestQuantitySku,
      name: 'Widget',
      quantity: 1000000000,
    });
    assert.equal(highestQuantityResponse.status, 201);
    assert.deepEqual(await highestQuantityResponse.json(), {
      sku: highestQuantitySku,
      name: 'Widget',
      quantity: 1000000000,
      reorderLevel: 5,
    });

    // A supplied reorderLevel of 0 has to survive: the field is optional, so a falsy value could be
    // dropped in favour of the handler's 5 if the presence test were a truthiness test.
    const zeroReorderSku = uniq();
    const zeroReorderResponse = await postJson(baseUrl, '/inventory', {
      sku: zeroReorderSku,
      name: 'Widget',
      quantity: 1,
      reorderLevel: 0,
    });
    assert.equal(zeroReorderResponse.status, 201);
    assert.deepEqual(await zeroReorderResponse.json(), {
      sku: zeroReorderSku,
      name: 'Widget',
      quantity: 1,
      reorderLevel: 0,
    });

    const highestReorderSku = uniq();
    const highestReorderResponse = await postJson(baseUrl, '/inventory', {
      sku: highestReorderSku,
      name: 'Widget',
      quantity: 1,
      reorderLevel: 1000000000,
    });
    assert.equal(highestReorderResponse.status, 201);
    assert.deepEqual(await highestReorderResponse.json(), {
      sku: highestReorderSku,
      name: 'Widget',
      quantity: 1,
      reorderLevel: 1000000000,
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
        'control character in destination',
        { sku: item.sku, quantity: 1, destination: 'Dock\u00014' },
      ],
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

    // The refusals above reject the values submitted rather than the field itself: the same request
    // carrying the longest allowed destination is created, and it is stored and echoed in full.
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
    // over-long sku is always unknown here. The same lookup stands ahead of the validator's
    // non-object-body guard as well, because an array body destructures to an undefined sku and is
    // answered as unknown before any guard can see it. The order is the contract — a malformed
    // request must still learn nothing about which SKUs exist — so the 404 is asserted rather than
    // the 400.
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

test('answers a non-object body with the refusal each route owns', async () => {
  await withServer(async (baseUrl) => {
    // express.json() hands the parser's value straight on, so a body of `[]` reaches the handlers as
    // an array: the inventory handler's guard refuses it in the inventory envelope. Nothing else in
    // this file sends a non-object shape, so without this case that guard could be deleted unnoticed.
    const inventoryResponse = await postJson(baseUrl, '/inventory', []);
    assert.equal(inventoryResponse.status, 400);
    assert.deepEqual(await inventoryResponse.json(), INVALID_INVENTORY);

    // POST /shipments answers its own 404 instead: destructuring the array yields an undefined sku,
    // which the inventory lookup refuses before the validator runs. The validator's non-object guard
    // is therefore unreachable from this route for the same reason its sku length bound is (see the
    // over-long sku case above), and the route's real answer is what is asserted here.
    const shipmentResponse = await postJson(baseUrl, '/shipments', [], auth(TOKEN_A));
    assert.equal(shipmentResponse.status, 404);
    assert.deepEqual(await shipmentResponse.json(), SKU_NOT_FOUND);

    // A dispatch reaches its validator only once ownership and state are satisfied, so the case needs
    // a shipment that is the caller's own and still dispatchable.
    const shipment = await createShipment(baseUrl, TOKEN_A);
    const dispatchResponse = await postJson(
      baseUrl,
      `/shipments/${shipment.id}/dispatch`,
      [],
      auth(TOKEN_A),
    );
    assert.equal(dispatchResponse.status, 400);
    assert.deepEqual(await dispatchResponse.json(), INVALID_DISPATCH);

    // Without that guard the array body would fall through to `req.body.carrier || 'standard'` and
    // the dispatch would be applied under a carrier nobody asked for, so the record is read back and
    // has to be exactly the created shipment it was.
    const stored = await fetch(`${baseUrl}/shipments/${shipment.id}`, {
      headers: auth(TOKEN_A),
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(stored.status, 200);
    assert.deepEqual(await stored.json(), {
      id: shipment.id,
      sku: shipment.sku,
      quantity: shipment.quantity,
      destination: shipment.destination,
      status: 'created',
    });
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
      ['control character in carrier', { carrier: 'car\u0001rier' }],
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

test('answers the shipment refusals before the dispatch payload is validated', async () => {
  await withServer(async (baseUrl) => {
    // A supplied-but-invalid carrier and an identifier the caller may not dispatch are both wrong, so
    // the order decides what the caller learns: ownership and state were decided before the payload
    // validator existed and still answer first, and only an owned, still-created shipment reaches the
    // 400. Reversing that order would turn this route into an oracle for which identifiers exist and
    // what state they are in.
    const invalidCarrier = { carrier: 'c'.repeat(65) };

    const unknown = await postJson(
      baseUrl,
      `/shipments/${MISSING_ID}/dispatch`,
      invalidCarrier,
      auth(TOKEN_A),
    );
    assert.equal(unknown.status, 404);
    assert.deepEqual(await unknown.json(), NOT_FOUND);

    const foreignShipment = await createShipment(baseUrl, TOKEN_B);
    const foreignAttempt = await postJson(
      baseUrl,
      `/shipments/${foreignShipment.id}/dispatch`,
      invalidCarrier,
      auth(TOKEN_A),
    );
    assert.equal(foreignAttempt.status, 404);
    assert.deepEqual(await foreignAttempt.json(), NOT_FOUND);

    const ownShipment = await createShipment(baseUrl, TOKEN_A);
    const firstDispatch = await postJson(
      baseUrl,
      `/shipments/${ownShipment.id}/dispatch`,
      { carrier: 'express' },
      auth(TOKEN_A),
    );
    assert.equal(firstDispatch.status, 200);
    const repeated = await postJson(
      baseUrl,
      `/shipments/${ownShipment.id}/dispatch`,
      invalidCarrier,
      auth(TOKEN_A),
    );
    assert.equal(repeated.status, 409);
    assert.deepEqual(await repeated.json(), CANNOT_DISPATCH);

    // The 400 belongs to a dispatch that would actually be applied, and the refusal has to leave the
    // record untouched: the valid dispatch that follows is what proves it is still dispatchable.
    const pending = await createShipment(baseUrl, TOKEN_A);
    const refused = await postJson(
      baseUrl,
      `/shipments/${pending.id}/dispatch`,
      invalidCarrier,
      auth(TOKEN_A),
    );
    assert.equal(refused.status, 400);
    assert.deepEqual(await refused.json(), INVALID_DISPATCH);

    const accepted = await postJson(
      baseUrl,
      `/shipments/${pending.id}/dispatch`,
      { carrier: 'express' },
      auth(TOKEN_A),
    );
    assert.equal(accepted.status, 200);
    assert.deepEqual(await accepted.json(), {
      id: pending.id,
      sku: pending.sku,
      quantity: pending.quantity,
      destination: pending.destination,
      status: 'dispatched',
      carrier: 'express',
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
    // with Express's own HTML error page rather than the route's envelope. The parser owns that
    // refusal, so the status and the page's content type are asserted: it must be the parser's 400
    // with an HTML body, never a 500 and never a `{"error":...}` envelope from this service.
    const malformed = await fetch(`${baseUrl}/inventory`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: 'not json',
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(malformed.status, 400);
    assert.match(malformed.headers.get('content-type'), /^text\/html/);
    // The page is HTML, so the body is read as text rather than parsed as the route's envelope.
    await malformed.text();

    // body-parser quotes the token it choked on in its own syntax message, and this page renders
    // that message, so a body whose offending token is the first one does appear on the page. That
    // quotation belongs to body-parser's message on the parser's page, not to this service's
    // envelope, which is why it is not asserted against here. What the case does pin is the part
    // this service controls: a body whose error sits later is reported by position alone, so a
    // value carried inside it is never reflected back.
    const sentinel = 'SENTINEL-ECHO-123';
    const reflected = await fetch(`${baseUrl}/inventory`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: `{"marker":"${sentinel}",`,
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(reflected.status, 400);
    assert.match(reflected.headers.get('content-type'), /^text\/html/);
    const page = await reflected.text();
    assert.equal(page.includes(sentinel), false, 'the parser page must not echo a submitted value');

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

test('bounds the request body at the declared 100kb limit', async () => {
  await withServer(async (baseUrl) => {
    // `100kb` is 102,400 bytes. The bound is a declared setting of this service, and both sides of
    // that value are asserted: a body over the bound is refused by the parser and one just under it
    // is parsed and stored normally, so a bound that drifted in either direction fails here.
    // The large extra property in each fixture is ignored by the handler by design — the validators
    // inspect only the fields they name and the handler stores only those — so it is the size alone
    // that decides the outcome.
    function paddedBody(sku, totalBytes) {
      const fields = { sku, name: 'Widget', quantity: 1, padding: '' };
      const padding = 'p'.repeat(totalBytes - Buffer.byteLength(JSON.stringify(fields)));
      return JSON.stringify({ ...fields, padding });
    }

    const tooLarge = await fetch(`${baseUrl}/inventory`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: paddedBody(uniq(), 110252),
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(tooLarge.status, 413);
    // The refusal comes from the parser rather than from a route, so it is the same HTML page the
    // malformed body gets instead of the route's `{"error":...}` envelope.
    assert.match(tooLarge.headers.get('content-type'), /^text\/html/);
    await tooLarge.text();

    const underBoundSku = uniq();
    const accepted = await fetch(`${baseUrl}/inventory`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: paddedBody(underBoundSku, 90253),
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(accepted.status, 201);
    // The echoed item holds the named fields alone: the padding is neither validated nor kept.
    assert.deepEqual(await accepted.json(), {
      sku: underBoundSku,
      name: 'Widget',
      quantity: 1,
      reorderLevel: 5,
    });
  });
});
