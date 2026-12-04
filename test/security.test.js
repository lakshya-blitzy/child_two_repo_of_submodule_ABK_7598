const test = require('node:test');
const assert = require('node:assert/strict');

// Limiters are built at require time, so set them first; the registry below re-parses per request.
process.env.RATE_LIMIT_WINDOW_MS = '60000';
process.env.RATE_LIMIT_MAX = '100000';
process.env.RATE_LIMIT_AUTH_WINDOW_MS = '60000';
process.env.RATE_LIMIT_AUTH_MAX = '100000';

const app = require('../src/server');

// The caller registry is read from the process environment and parsed per request, so assigning
// it here configures the app that has already been required, and T9 relies on the same property
// to empty it mid-run. Both tokens are test-only values.
process.env.WAREHOUSE_API_KEYS = 'warehouse-a:token-a,warehouse-b:token-b';

const TOKEN_A = 'token-a';
const TOKEN_B = 'token-b';
// Syntactically valid but never issued: creation ids come from crypto.randomUUID, so only the
// shape can be asserted and this value stands in for an identifier that does not exist.
const MISSING_ID = 'SHP-00000000-0000-4000-8000-000000000000';
const UUID_ID_PATTERN = /^SHP-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SEQUENTIAL_ID_PATTERN = /^SHP-\d+$/;
const UNAUTHORIZED = { error: 'unauthorized' };
const NOT_FOUND = { error: 'shipment not found' };

function auth(token) {
  return { authorization: `Bearer ${token}` };
}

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

let skuSequence = 0;

// The app is required once, so the inventory and shipment stores are module-level and shared by
// every test in this file: each test seeds its own SKU and creates its own shipment. Seeding
// needs no credential because POST /inventory is deliberately left anonymous.
async function createShipment(baseUrl, token, options = {}) {
  const {
    quantity = 1,
    destination = 'Dock 4',
    body = {},
    stock = quantity,
    sku = `SKU-${process.pid}-${(skuSequence += 1)}`,
  } = options;

  const seeded = await fetch(`${baseUrl}/inventory`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sku, name: `Item ${sku}`, quantity: stock }),
  });
  assert.equal(seeded.status, 201);

  const response = await fetch(`${baseUrl}/shipments`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...auth(token) },
    body: JSON.stringify({ sku, quantity, destination, ...body }),
  });
  assert.equal(response.status, 201);
  const shipment = await response.json();
  assert.equal(shipment.sku, sku);
  return shipment;
}

function fetchShipment(baseUrl, id, headers) {
  return fetch(`${baseUrl}/shipments/${id}`, { headers });
}

function dispatchShipment(baseUrl, id, headers) {
  return fetch(`${baseUrl}/shipments/${id}/dispatch`, { method: 'POST', headers });
}

// A refusal for a record that belongs to someone else must be indistinguishable from the answer
// for an identifier that does not exist, so both the status and the body are compared: the
// status alone would leave the route usable as an existence oracle.
async function assertRefusedLikeUnknown(response, unknownResponse) {
  const body = await response.json();
  const unknownBody = await unknownResponse.json();
  assert.equal(response.status, 404);
  assert.deepEqual(response.status, unknownResponse.status);
  assert.deepEqual(body, NOT_FOUND);
  assert.deepEqual(body, unknownBody);
}

test('T1 refuses a read with no credential', async () => {
  await withServer(async (baseUrl) => {
    const shipment = await createShipment(baseUrl, TOKEN_A);
    // The identifier was created moments ago, so the refusal provably comes from the credential
    // check rather than from a record that is missing.
    const response = await fetchShipment(baseUrl, shipment.id, {});
    assert.equal(response.status, 401);
    assert.deepEqual(await response.json(), UNAUTHORIZED);
  });
});

test('T2 refuses every credential that matches no registry entry', async () => {
  await withServer(async (baseUrl) => {
    const shipment = await createShipment(baseUrl, TOKEN_A);
    const cases = [
      ['absent header', {}],
      ['empty header value', { authorization: '' }],
      ['bare scheme', { authorization: 'Bearer' }],
      ['scheme with no token', { authorization: 'Bearer ' }],
      ['wrong scheme', { authorization: `Basic ${TOKEN_A}` }],
      ['unknown token', { authorization: 'Bearer token-zzz' }],
      // One header carrying two credentials is refused outright rather than parsed down to its
      // first entry, which is what the anchored pattern buys.
      ['joined credentials', { authorization: 'Bearer token-a, Bearer token-b' }],
    ];
    for (const [label, headers] of cases) {
      const response = await fetchShipment(baseUrl, shipment.id, headers);
      assert.equal(response.status, 401, label);
      assert.deepEqual(await response.json(), UNAUTHORIZED, label);
    }
  });
});

test('T3 answers an unentitled caller exactly as it answers an unknown identifier', async () => {
  await withServer(async (baseUrl) => {
    // A non-owner's answer must be the same whether the record is still created or already
    // dispatched, so the refusal is compared with the unknown identifier in both states.
    const shipment = await createShipment(baseUrl, TOKEN_A);
    // Both requests authenticate as caller B, so ownership is the only difference between them.
    const foreign = await fetchShipment(baseUrl, shipment.id, auth(TOKEN_B));
    const unknown = await fetchShipment(baseUrl, MISSING_ID, auth(TOKEN_B));
    await assertRefusedLikeUnknown(foreign, unknown);

    // Dispatch moves the record into its second state, where the owner's read must still carry
    // exactly the public fields, now including the carrier the dispatch wrote.
    const dispatched = await dispatchShipment(baseUrl, shipment.id, auth(TOKEN_A));
    assert.equal(dispatched.status, 200);
    const readAsOwner = await fetchShipment(baseUrl, shipment.id, auth(TOKEN_A));
    assert.equal(readAsOwner.status, 200);
    const ownerBody = await readAsOwner.json();
    assert.deepEqual(ownerBody, {
      id: shipment.id,
      sku: shipment.sku,
      quantity: shipment.quantity,
      destination: shipment.destination,
      status: 'dispatched',
      carrier: 'standard',
    });
    assert.equal(Object.hasOwn(ownerBody, 'owner'), false);

    // The same unentitled caller on the same record in its dispatched state must be answered
    // exactly as an unknown identifier is: an ownership comparison that only applies while the
    // record is created would serve this record to caller B here.
    const foreignAfterDispatch = await fetchShipment(baseUrl, shipment.id, auth(TOKEN_B));
    const unknownAfterDispatch = await fetchShipment(baseUrl, MISSING_ID, auth(TOKEN_B));
    await assertRefusedLikeUnknown(foreignAfterDispatch, unknownAfterDispatch);
  });
});

test('T4 returns the owner a shipment carrying only the public fields', async () => {
  await withServer(async (baseUrl) => {
    const destination = 'Dock 4, Rotterdam';
    const shipment = await createShipment(baseUrl, TOKEN_A, { quantity: 2, destination });
    const response = await fetchShipment(baseUrl, shipment.id, auth(TOKEN_A));
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.deepEqual(body, {
      id: shipment.id,
      sku: shipment.sku,
      quantity: 2,
      destination,
      status: 'created',
    });
    assert.equal(Object.hasOwn(body, 'owner'), false);
    assert.deepEqual(Object.keys(body).sort(), ['destination', 'id', 'quantity', 'sku', 'status']);
  });
});

test('T5 issues identifiers that cannot be walked', async () => {
  await withServer(async (baseUrl) => {
    const first = await createShipment(baseUrl, TOKEN_A);
    const second = await createShipment(baseUrl, TOKEN_A);
    for (const shipment of [first, second]) {
      assert.match(shipment.id, UUID_ID_PATTERN);
      assert.doesNotMatch(shipment.id, SEQUENTIAL_ID_PATTERN);
    }
    assert.notEqual(first.id, second.id);

    // Neither equal nor consecutive: a counter produces a pair with the same stem whose numeric
    // run is one step apart (SHP-1 then SHP-2, and SHP-9 then SHP-10 across the length change),
    // which is what this refuses. An identifier with no trailing numeric run has no order in
    // which two of them could be consecutive, and a v4 uuid pair matching in every character but
    // a final digit run does not occur in practice, so the check does not rest on random digits.
    const splitId = (id) => {
      const match = /^(.*?)(\d+)$/.exec(id);
      return match ? { stem: match[1], digits: Number(match[2]) } : null;
    };
    const firstParts = splitId(first.id);
    const secondParts = splitId(second.id);
    const oneStepApart =
      firstParts !== null &&
      secondParts !== null &&
      firstParts.stem === secondParts.stem &&
      Math.abs(firstParts.digits - secondParts.digits) === 1;
    assert.equal(oneStepApart, false, 'successive identifiers form a one-step numeric progression');
  });
});

test('T6 protects dispatch with the same credential and ownership decision as the read', async () => {
  await withServer(async (baseUrl) => {
    const anonymousTarget = await createShipment(baseUrl, TOKEN_A);
    const anonymous = await dispatchShipment(baseUrl, anonymousTarget.id, {});
    assert.equal(anonymous.status, 401);
    assert.deepEqual(await anonymous.json(), UNAUTHORIZED);

    const foreignTarget = await createShipment(baseUrl, TOKEN_A);
    const foreign = await dispatchShipment(baseUrl, foreignTarget.id, auth(TOKEN_B));
    const unknown = await dispatchShipment(baseUrl, MISSING_ID, auth(TOKEN_B));
    await assertRefusedLikeUnknown(foreign, unknown);
    // The refused dispatch changed nothing: the record is still dispatchable by its owner.
    const afterRefusal = await fetchShipment(baseUrl, foreignTarget.id, auth(TOKEN_A));
    assert.equal(afterRefusal.status, 200);
    assert.equal((await afterRefusal.json()).status, 'created');

    const ownedTarget = await createShipment(baseUrl, TOKEN_A);
    const dispatched = await dispatchShipment(baseUrl, ownedTarget.id, auth(TOKEN_A));
    assert.equal(dispatched.status, 200);
    const body = await dispatched.json();
    // The request body carries no carrier, so the projection reports the default one.
    assert.deepEqual(body, {
      id: ownedTarget.id,
      sku: ownedTarget.sku,
      quantity: ownedTarget.quantity,
      destination: ownedTarget.destination,
      status: 'dispatched',
      carrier: 'standard',
    });
    assert.equal(Object.hasOwn(body, 'owner'), false);
  });
});

test('T7 refuses a non-owner dispatch of a dispatched record as 404 rather than 409', async () => {
  await withServer(async (baseUrl) => {
    // This record is already dispatched, and a non-owner's answer must be the same whether the
    // record is created or dispatched: both the dispatch and the read of it are compared with an
    // unknown identifier.
    const shipment = await createShipment(baseUrl, TOKEN_A);
    const dispatched = await dispatchShipment(baseUrl, shipment.id, auth(TOKEN_A));
    assert.equal(dispatched.status, 200);

    // The ownership comparison precedes the state guard, so a non-owner cannot learn the
    // record's state: a 409 would confirm both that it exists and that it is already spent.
    const foreign = await dispatchShipment(baseUrl, shipment.id, auth(TOKEN_B));
    assert.notEqual(foreign.status, 409);
    const unknown = await dispatchShipment(baseUrl, MISSING_ID, auth(TOKEN_B));
    await assertRefusedLikeUnknown(foreign, unknown);

    // Reading the dispatched record is refused the same way, so an ownership comparison made
    // conditional on the record still being created would be caught here rather than pass.
    const foreignRead = await fetchShipment(baseUrl, shipment.id, auth(TOKEN_B));
    const unknownRead = await fetchShipment(baseUrl, MISSING_ID, auth(TOKEN_B));
    await assertRefusedLikeUnknown(foreignRead, unknownRead);
  });
});

test('T8 keeps shaped identifiers behind the credential check', async () => {
  await withServer(async (baseUrl) => {
    const shipment = await createShipment(baseUrl, TOKEN_A);
    // Measured on Express 4.22.3's default non-strict routing: a percent-encoded identifier and
    // a single trailing slash both match the route and decode to the same parameter, so the
    // credential check decides before the identifier is interpreted at all.
    const encoded = shipment.id.replaceAll('-', '%2D');
    const prefixed = `%53${shipment.id.slice(1)}`;

    for (const shape of [encoded, prefixed, `${shipment.id}/`]) {
      const response = await fetch(`${baseUrl}/shipments/${shape}`, {});
      assert.equal(response.status, 401, shape);
      assert.deepEqual(await response.json(), UNAUTHORIZED, shape);
    }

    const byOwner = await fetch(`${baseUrl}/shipments/${encoded}`, { headers: auth(TOKEN_A) });
    assert.equal(byOwner.status, 200);
    assert.equal((await byOwner.json()).id, shipment.id);

    const byNonOwner = await fetch(`${baseUrl}/shipments/${encoded}`, { headers: auth(TOKEN_B) });
    assert.equal(byNonOwner.status, 404);
    assert.deepEqual(await byNonOwner.json(), NOT_FOUND);

    // An extra path segment does not match the route at all, and the router's own 404 carries an
    // HTML body rather than the JSON envelope, so only the status is asserted here.
    const extra = await fetch(`${baseUrl}/shipments/${shipment.id}/extra`, {
      headers: auth(TOKEN_A),
    });
    assert.equal(extra.status, 404);
  });
});

test('T9 fails closed when no credential registry is configured', async () => {
  await withServer(async (baseUrl) => {
    const shipment = await createShipment(baseUrl, TOKEN_A);
    const configured = process.env.WAREHOUSE_API_KEYS;
    try {
      process.env.WAREHOUSE_API_KEYS = '';
      const response = await fetchShipment(baseUrl, shipment.id, auth(TOKEN_A));
      assert.equal(response.status, 401);
      assert.deepEqual(await response.json(), UNAUTHORIZED);
    } finally {
      process.env.WAREHOUSE_API_KEYS = configured;
    }
    // Restoration is asserted rather than assumed, so this test cannot poison a later one.
    const restored = await fetchShipment(baseUrl, shipment.id, auth(TOKEN_A));
    assert.equal(restored.status, 200);
  });
});

test('T10 takes ownership from the verified credential, not from the request body', async () => {
  await withServer(async (baseUrl) => {
    // The create handler reads only sku, quantity and destination, so a body that names another
    // caller is discarded rather than believed.
    const shipment = await createShipment(baseUrl, TOKEN_A, {
      body: { owner: 'warehouse-b', caller: 'warehouse-b' },
    });

    const asB = await fetchShipment(baseUrl, shipment.id, auth(TOKEN_B));
    assert.equal(asB.status, 404);
    assert.deepEqual(await asB.json(), NOT_FOUND);

    const asA = await fetchShipment(baseUrl, shipment.id, auth(TOKEN_A));
    assert.equal(asA.status, 200);
    assert.deepEqual(await asA.json(), {
      id: shipment.id,
      sku: shipment.sku,
      quantity: shipment.quantity,
      destination: shipment.destination,
      status: 'created',
    });

    // Only the Authorization header is read and a caller id never travels on the request, so a
    // header naming another caller changes nothing: caller A is still served its own record.
    const asAWithForeignHeaders = await fetchShipment(baseUrl, shipment.id, {
      ...auth(TOKEN_A),
      'x-caller': 'warehouse-b',
      'x-user': 'warehouse-b',
    });
    assert.equal(asAWithForeignHeaders.status, 200);
    const headerBody = await asAWithForeignHeaders.json();
    assert.deepEqual(headerBody, {
      id: shipment.id,
      sku: shipment.sku,
      quantity: shipment.quantity,
      destination: shipment.destination,
      status: 'created',
    });
    assert.equal(Object.hasOwn(headerBody, 'owner'), false);

    // Naming the owner in a header does not upgrade an unentitled credential: caller B is still
    // refused with the unknown-identifier body rather than served as caller A.
    const asBWithOwnerHeaders = await fetchShipment(baseUrl, shipment.id, {
      ...auth(TOKEN_B),
      'x-caller': 'warehouse-a',
      'x-user': 'warehouse-a',
    });
    assert.equal(asBWithOwnerHeaders.status, 404);
    assert.deepEqual(await asBWithOwnerHeaders.json(), NOT_FOUND);

    // The dispatch route resolves the caller from the same verified credential, so a header
    // naming another caller leaves the owner's dispatch working and attributed to caller A.
    const dispatchedWithHeaders = await dispatchShipment(baseUrl, shipment.id, {
      ...auth(TOKEN_A),
      'x-caller': 'warehouse-b',
    });
    assert.equal(dispatchedWithHeaders.status, 200);
    assert.equal((await dispatchedWithHeaders.json()).status, 'dispatched');
  });
});
