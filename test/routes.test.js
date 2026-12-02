const test = require('node:test');
const assert = require('node:assert/strict');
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

// A request the service accepts but never answers must fail the test that issued it rather than
// stall the runner for the whole file, so every request these helpers send carries its own bound.
const REQUEST_TIMEOUT_MS = 5000;

// Everything below that concerns the payload guard pins the POST /inventory contract that guard
// enforces: `sku` must be a string of at most 64 characters and `name` one of at most 200, each
// non-empty once trimmed, and `reorderLevel` and `quantity` must both be non-negative integers.
// The bounds exist because GET /inventory re-serves every stored record on every read, so an
// unbounded field would be multiplied by the read path. Every guard refusal answers the one
// constant body that names no field, and leaves the store exactly as it found it — same records,
// same size — so a payload the guard rejects provably writes nothing.

// The exported app is required once, so the inventory Map is module-level and shared by every test
// in this file. Each case that can reach the store carries a sku unique to itself, store state is
// asserted as a length delta rather than an absolute size, and no test depends on the order the
// cases run in.
async function withServer(run) {
  const server = app.listen(0);
  const { port } = server.address();
  try {
    return await run(`http://127.0.0.1:${port}`);
  } finally {
    server.close();
  }
}

// The response body is read as text once and parsed from that text, so a failing assertion shows
// exactly what the service said rather than a re-serialised value.
async function postInventory(baseUrl, payload) {
  const response = await fetch(`${baseUrl}/inventory`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const text = await response.text();
  return { status: response.status, text, json: JSON.parse(text) };
}

async function getInventory(baseUrl) {
  const response = await fetch(`${baseUrl}/inventory`, {
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const text = await response.text();
  assert.equal(response.status, 200, `GET /inventory returned ${response.status}: ${text}`);
  return { text, items: JSON.parse(text) };
}

// One refusal contract for every rejected class: the status, the constant body that names no
// field, and a store unchanged in both size and contents, because a request the guard refuses must
// write nothing. A case whose answer depends on store state carries a `setup` payload, posted and
// proved accepted before the store is read, so the comparison covers the refused post alone. Size
// alone would not do for such a case: a refused write to the sku the setup just stored would
// overwrite that record in place and leave the count untouched.
async function assertRefused(baseUrl, payload, setup) {
  if (setup) {
    const created = await postInventory(baseUrl, setup);
    assert.equal(created.status, 201, `POST /inventory returned ${created.status}: ${created.text}`);
  }
  const before = await getInventory(baseUrl);
  const { status, text, json } = await postInventory(baseUrl, payload);
  assert.equal(status, 400, `POST /inventory returned ${status}: ${text}`);
  assert.deepEqual(json, { error: 'invalid inventory payload' }, `POST /inventory body: ${text}`);
  const after = await getInventory(baseUrl);
  assert.equal(
    after.items.length,
    before.items.length,
    `POST /inventory changed the store from ${before.items.length} to ${after.items.length} records: ${after.text}`,
  );
  assert.deepEqual(
    after.items,
    before.items,
    `POST /inventory changed the stored records: ${after.text}`,
  );
}

// Cases refused by the clause under test alone: every other field is valid, so no other clause can
// turn the payload into a 400. A case whose invalid field is `sku` needs no unique key and cannot
// have one: it is refused before the store is consulted, so it creates no key and matches none.
const DETECTION_CASES = [
  { title: 'an array sku', payload: { sku: ['A'], name: 'Widget', quantity: 1 } },
  { title: 'an array name', payload: { sku: 'R-ARRAY-N', name: ['W'], quantity: 1 } },
  {
    title: 'an array reorderLevel',
    payload: { sku: 'R-ARRAY-R', name: 'Widget', quantity: 1, reorderLevel: [5] },
  },
  { title: 'an object sku', payload: { sku: { a: 1 }, name: 'Widget', quantity: 1 } },
  { title: 'an object name', payload: { sku: 'R-OBJECT-N', name: { x: 1 }, quantity: 1 } },
  {
    title: 'an object reorderLevel',
    payload: { sku: 'R-OBJECT-R', name: 'Widget', quantity: 1, reorderLevel: { n: 5 } },
  },
  { title: 'a numeric sku', payload: { sku: 42, name: 'Widget', quantity: 1 } },
  { title: 'a numeric name', payload: { sku: 'R-NUMBER-N', name: 99, quantity: 1 } },
  { title: 'a boolean sku', payload: { sku: true, name: 'Widget', quantity: 1 } },
  {
    title: 'a string reorderLevel',
    payload: { sku: 'R-STRING', name: 'Widget', quantity: 1, reorderLevel: '7' },
  },
  // A bare NaN or Infinity is not JSON and the parser refuses it before the handler runs, so the
  // class is exercised through the string that spells one, which the guard refuses as a non-number.
  {
    title: 'the string "NaN" as reorderLevel',
    payload: { sku: 'R-NAN', name: 'Widget', quantity: 1, reorderLevel: 'NaN' },
  },
  {
    title: 'a negative reorderLevel',
    payload: { sku: 'R-NEG', name: 'Widget', quantity: 1, reorderLevel: -4 },
  },
  {
    title: 'a fractional reorderLevel',
    payload: { sku: 'R-FLOAT', name: 'Widget', quantity: 1, reorderLevel: 2.5 },
  },
  // `null` is not `undefined`, so the destructuring default of 5 does not apply to it; the value
  // reaches the guard, where Number.isInteger(null) is false and the payload is refused.
  {
    title: 'a null reorderLevel',
    payload: { sku: 'R-NULL', name: 'Widget', quantity: 1, reorderLevel: null },
  },
  { title: 'a whitespace-only sku', payload: { sku: '   ', name: 'Widget', quantity: 1 } },
  // The escape is a real tab, so this name is non-empty by length and empty once trimmed.
  { title: 'a whitespace-only name', payload: { sku: 'R-WS', name: '  \t ', quantity: 1 } },
  {
    title: 'a sku above the 64-character bound',
    payload: { sku: 'S'.repeat(65), name: 'Widget', quantity: 1 },
  },
  {
    title: 'a name above the 200-character bound',
    payload: { sku: 'R-LONG', name: 'n'.repeat(201), quantity: 1 },
  },
  // The clauses must run ahead of the duplicate lookup: this sku is already stored, so only a clause
  // evaluated before that lookup can answer 400 instead of 409 {"error":"duplicate sku"}, which would
  // tell the caller the sku exists. A malformed sku cannot prove the order, because a non-string
  // never matches a stored string key and both orderings answer alike, so the invalid field here is
  // reorderLevel.
  {
    title: 'a negative reorderLevel under an already-stored sku, ahead of the duplicate 409',
    setup: { sku: 'DUP-1', name: 'Widget', quantity: 1 },
    payload: { sku: 'DUP-1', name: 'Widget', quantity: 1, reorderLevel: -4 },
  },
];

for (const { title, payload, setup } of DETECTION_CASES) {
  test(`POST /inventory refuses ${title}`, async () => {
    await withServer((baseUrl) => assertRefused(baseUrl, payload, setup));
  });
}

// Classes the field rules reject independently of which clause answers them: they pin both the
// status and the body a caller receives, not the clause that produces them.
const REGRESSION_CASES = [
  { title: 'an empty sku', payload: { sku: '', name: 'Widget', quantity: 1 } },
  { title: 'an empty name', payload: { sku: 'G-EMPTY-N', name: '', quantity: 1 } },
  { title: 'a null sku', payload: { sku: null, name: 'Widget', quantity: 1 } },
  { title: 'a null name', payload: { sku: 'G-NULL-N', name: null, quantity: 1 } },
  { title: 'an empty body', payload: {} },
  { title: 'an absent name', payload: { sku: 'G-MISS-N', quantity: 1 } },
  { title: 'an absent quantity', payload: { sku: 'G-MISS-Q', name: 'Widget' } },
  { title: 'a negative quantity', payload: { sku: 'G-NEG-Q', name: 'Widget', quantity: -1 } },
  { title: 'a fractional quantity', payload: { sku: 'G-FLOAT-Q', name: 'Widget', quantity: 1.5 } },
  {
    title: 'a numeric string quantity',
    payload: { sku: 'G-STR-Q', name: 'Widget', quantity: '2' },
  },
];

for (const { title, payload } of REGRESSION_CASES) {
  test(`POST /inventory still refuses ${title}`, async () => {
    await withServer((baseUrl) => assertRefused(baseUrl, payload));
  });
}

test('POST /inventory stores a valid item and defaults reorderLevel to 5', async () => {
  await withServer(async (baseUrl) => {
    const { status, text, json } = await postInventory(baseUrl, {
      sku: 'OK-VALID',
      name: 'Widget',
      quantity: 1,
    });
    assert.equal(status, 201, `POST /inventory returned ${status}: ${text}`);
    assert.deepEqual(
      json,
      { sku: 'OK-VALID', name: 'Widget', quantity: 1, reorderLevel: 5 },
      `POST /inventory stored item: ${text}`,
    );
    // Asserted on its own so a failure reads as the default breaking rather than a body drift.
    assert.equal(json.reorderLevel, 5, `POST /inventory default reorderLevel: ${text}`);
  });
});

test('POST /inventory honours an explicit reorderLevel', async () => {
  await withServer(async (baseUrl) => {
    const { status, text, json } = await postInventory(baseUrl, {
      sku: 'OK-LEVEL',
      name: 'Widget',
      quantity: 2,
      reorderLevel: 12,
    });
    assert.equal(status, 201, `POST /inventory returned ${status}: ${text}`);
    assert.deepEqual(
      json,
      { sku: 'OK-LEVEL', name: 'Widget', quantity: 2, reorderLevel: 12 },
      `POST /inventory stored item: ${text}`,
    );
  });
});

test('POST /inventory refuses a sku that is already stored', async () => {
  await withServer(async (baseUrl) => {
    const payload = { sku: 'OK-DUP', name: 'Widget', quantity: 1 };
    const created = await postInventory(baseUrl, payload);
    assert.equal(created.status, 201, `POST /inventory returned ${created.status}: ${created.text}`);
    const refused = await postInventory(baseUrl, payload);
    assert.equal(refused.status, 409, `POST /inventory returned ${refused.status}: ${refused.text}`);
    assert.deepEqual(
      refused.json,
      { error: 'duplicate sku' },
      `POST /inventory body: ${refused.text}`,
    );
  });
});

test('GET /inventory serves a stored record with all four fields intact', async () => {
  await withServer(async (baseUrl) => {
    const payload = { sku: 'OK-READ', name: 'Widget', quantity: 3, reorderLevel: 7 };
    const created = await postInventory(baseUrl, payload);
    assert.equal(created.status, 201, `POST /inventory returned ${created.status}: ${created.text}`);
    const { text, items } = await getInventory(baseUrl);
    const record = items.find((item) => item.sku === payload.sku);
    assert.ok(record, `GET /inventory holds no record for ${payload.sku}: ${text}`);
    assert.deepEqual(record, payload, `GET /inventory record: ${text}`);
  });
});

test('GET /inventory serves a stored record with well-typed fields', async () => {
  await withServer(async (baseUrl) => {
    const payload = { sku: 'OK-TYPED', name: 'Widget', quantity: 2, reorderLevel: 4 };
    const created = await postInventory(baseUrl, payload);
    assert.equal(created.status, 201, `POST /inventory returned ${created.status}: ${created.text}`);
    const { text, items } = await getInventory(baseUrl);
    const record = items.find((item) => item.sku === payload.sku);
    assert.ok(record, `GET /inventory holds no record for ${payload.sku}: ${text}`);
    assert.equal(typeof record.sku, 'string', `GET /inventory sku type: ${text}`);
    assert.equal(typeof record.name, 'string', `GET /inventory name type: ${text}`);
    assert.equal(typeof record.quantity, 'number', `GET /inventory quantity type: ${text}`);
    assert.equal(typeof record.reorderLevel, 'number', `GET /inventory reorderLevel type: ${text}`);
  });
});

// The accepted edge of each rule, where an off-by-one or a falsy default would show: 0 must not be
// replaced by the default of 5, and a value exactly at a bound must not be refused.
const BOUNDARY_CASES = [
  {
    title: 'a sku of exactly 64 characters',
    payload: { sku: 'S'.repeat(64), name: 'Widget', quantity: 1 },
    expected: { sku: 'S'.repeat(64), name: 'Widget', quantity: 1, reorderLevel: 5 },
  },
  {
    title: 'a name of exactly 200 characters',
    payload: { sku: 'OK-BOUND-N', name: 'n'.repeat(200), quantity: 1 },
    expected: { sku: 'OK-BOUND-N', name: 'n'.repeat(200), quantity: 1, reorderLevel: 5 },
  },
  {
    title: 'a reorderLevel of 0',
    payload: { sku: 'OK-BOUND-R', name: 'Widget', quantity: 1, reorderLevel: 0 },
    expected: { sku: 'OK-BOUND-R', name: 'Widget', quantity: 1, reorderLevel: 0 },
  },
  {
    title: 'a quantity of 0',
    payload: { sku: 'OK-BOUND-Q', name: 'Widget', quantity: 0 },
    expected: { sku: 'OK-BOUND-Q', name: 'Widget', quantity: 0, reorderLevel: 5 },
  },
];

for (const { title, payload, expected } of BOUNDARY_CASES) {
  test(`POST /inventory accepts ${title}`, async () => {
    await withServer(async (baseUrl) => {
      const { status, text, json } = await postInventory(baseUrl, payload);
      assert.equal(status, 201, `POST /inventory returned ${status}: ${text}`);
      assert.deepEqual(json, expected, `POST /inventory stored item: ${text}`);
    });
  });
}

// The parser runs before the handler, so a malformed body never reaches the guard: it keeps the
// parser's own 400 and its html page rather than the handler's json body.
test('POST /inventory leaves a malformed json body to the parser', async () => {
  await withServer(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/inventory`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"sku":',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const text = await response.text();
    const contentType = response.headers.get('content-type') ?? '';
    assert.equal(response.status, 400, `POST /inventory returned ${response.status}: ${text}`);
    assert.match(contentType, /^text\/html/, `POST /inventory content type: ${contentType}`);
    assert.equal(
      text.includes('invalid inventory payload'),
      false,
      `POST /inventory must not answer with the handler body: ${text}`,
    );
  });
});

// GET /inventory re-serves every stored record to any caller, so the store must never hold a
// record the guard did not inspect. Every record this file stores is well-typed by construction,
// so this holds regardless of the order the cases run in; the create below only keeps the check
// from passing on an empty store.
test('GET /inventory serves only well-typed records', async () => {
  await withServer(async (baseUrl) => {
    const created = await postInventory(baseUrl, {
      sku: 'OK-TYPES',
      name: 'Widget',
      quantity: 1,
      reorderLevel: 3,
    });
    assert.equal(created.status, 201, `POST /inventory returned ${created.status}: ${created.text}`);
    const { text, items } = await getInventory(baseUrl);
    assert.ok(items.length > 0, `GET /inventory returned no records: ${text}`);
    for (const item of items) {
      assert.equal(typeof item.sku, 'string', `GET /inventory sku type in ${text}`);
      assert.equal(typeof item.name, 'string', `GET /inventory name type in ${text}`);
      assert.equal(typeof item.quantity, 'number', `GET /inventory quantity type in ${text}`);
      assert.equal(typeof item.reorderLevel, 'number', `GET /inventory reorderLevel type in ${text}`);
    }
  });
});
