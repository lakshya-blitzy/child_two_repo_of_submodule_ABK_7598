const path = require('node:path');
const { spawn } = require('node:child_process');
const test = require('node:test');
const assert = require('node:assert/strict');
const app = require('../src/server');

// The registry is read from the process environment per request rather than at import, so
// assigning it here configures the app that has already been required. Every token below is a
// test-only value.
const VALID_REGISTRY = 'warehouse-a:token-a,warehouse-b:token-b';
process.env.WAREHOUSE_API_KEYS = VALID_REGISTRY;

const TOKEN_A = 'token-a';
// Syntactically valid but never issued, so the answer for it comes from a missing record rather
// than from a stored one: 404 proves the credential authenticated, 401 proves it did not.
const MISSING_ID = 'SHP-00000000-0000-4000-8000-000000000000';
const UNAUTHORIZED = { error: 'unauthorized' };
const NOT_FOUND = { error: 'shipment not found' };
const DIAGNOSTIC_PREFIX = 'warehouse API keys:';
const SERVICE_ROOT = path.join(__dirname, '..');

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

// Configures the registry for one assertion set and restores the valid value afterwards, so a
// failing case cannot leak its registry into the next one.
async function withRegistry(raw, body) {
  const configured = process.env.WAREHOUSE_API_KEYS;
  process.env.WAREHOUSE_API_KEYS = raw;
  try {
    return await body();
  } finally {
    process.env.WAREHOUSE_API_KEYS = configured;
  }
}

function auth(token) {
  return { authorization: `Bearer ${token}` };
}

function fetchShipment(baseUrl, id, headers) {
  return fetch(`${baseUrl}/shipments/${id}`, { headers });
}

// Every credential in the list must be refused: a registry the service cannot use holds no
// entry at all, so nothing it names may authenticate.
async function assertRefused(baseUrl, credentials, label) {
  for (const credential of credentials) {
    const response = await fetchShipment(baseUrl, MISSING_ID, auth(credential));
    assert.equal(response.status, 401, `${label} with token "${credential}"`);
    assert.deepEqual(await response.json(), UNAUTHORIZED, `${label} with token "${credential}"`);
  }
}

// Each registry holds at least one entry the service cannot use, and each credential listed is
// one a silently partial parse would have made usable: the truncated prefix of a token cut at a
// comma, the token of a second entry, or a token shared by or repeated under another caller id.
const FATAL_REGISTRIES = [
  ['a token truncated by a comma', 'a:to,ken', ['to', 'ken']],
  ['a truncated token beside a usable entry', 'a:to,ken,b:token-b', ['to', 'token-b']],
  ['a token containing whitespace', 'a:tok en', ['tok en']],
  ['a whitespace token beside a usable entry', 'a:tok en,b:token-b', ['tok en', 'token-b']],
  ['a token outside printable ASCII', 'a:café', ['café']],
  ['a non-ASCII token beside a usable entry', 'a:café,b:token-b', ['café', 'token-b']],
  ['one token under two caller ids', 'a:same,b:same', ['same']],
  ['a caller id registered twice', 'a:t1,a:t2', ['t1', 't2']],
  ['an entry with no colon', 'a,b:t2', ['t2']],
  ['an empty caller id', ':tok,b:token-b', ['tok', 'token-b']],
  ['an empty token', 'a:,b:token-b', ['a', 'token-b']],
  ['separators only', ' ,, , ,', ['anything']],
];

test('refuses every credential when any entry of the registry is unusable', async (t) => {
  await withServer(async (baseUrl) => {
    for (const [label, raw, credentials] of FATAL_REGISTRIES) {
      await t.test(label, async () => {
        const name = `${label} (${JSON.stringify(raw)})`;
        // One credential of each row is a valid sibling, and token-a is registered in no row, so
        // every refusal above comes from the whole registry being unusable rather than from the
        // presented value being unknown.
        await withRegistry(raw, () => assertRefused(baseUrl, [...credentials, TOKEN_A], name));
      });
    }
  });
});

test('authenticates a usable registry and still fails closed on an empty or unset one', async () => {
  await withServer(async (baseUrl) => {
    const anonymous = await fetchShipment(baseUrl, MISSING_ID, {});
    assert.equal(anonymous.status, 401);
    assert.deepEqual(await anonymous.json(), UNAUTHORIZED);

    // Both registry entries authenticate as themselves, and the record is simply absent.
    for (const token of [TOKEN_A, 'token-b']) {
      const response = await fetchShipment(baseUrl, MISSING_ID, auth(token));
      assert.equal(response.status, 404, token);
      assert.deepEqual(await response.json(), NOT_FOUND, token);
    }

    // The health route stays public whatever the registry holds.
    const health = await fetch(`${baseUrl}/health`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { status: 'ok' });

    await withRegistry('', () => assertRefused(baseUrl, [TOKEN_A], 'emptied registry'));
    await withRegistry('   ', () => assertRefused(baseUrl, [TOKEN_A], 'whitespace registry'));

    const configured = process.env.WAREHOUSE_API_KEYS;
    delete process.env.WAREHOUSE_API_KEYS;
    try {
      await assertRefused(baseUrl, [TOKEN_A], 'unset registry');
    } finally {
      process.env.WAREHOUSE_API_KEYS = configured;
    }
  });
});

test('keeps a token containing a colon usable exactly as written', async () => {
  await withServer(async (baseUrl) => {
    // A caller id may not contain ':', so everything after the first colon is the token and a
    // token that itself contains one is reported but never rejected.
    for (const registry of ['warehouse-a:to:ken', 'warehouse-a:to:ken,warehouse-b:token-b']) {
      await withRegistry(registry, async () => {
        const presented = await fetchShipment(baseUrl, MISSING_ID, auth('to:ken'));
        assert.equal(presented.status, 404, registry);
        assert.deepEqual(await presented.json(), NOT_FOUND, registry);
        // The truncated prefix is not a credential of its own.
        await assertRefused(baseUrl, ['to', 'warehouse-a'], registry);
      });
    }
  });
});

// The module binds no port, so requiring it in a child evaluates the startup diagnostic and
// exits: only the exit status and stderr are of interest, and the child runs with its own
// environment so the case cannot disturb this process's registry.
function bootServer(rawRegistry) {
  const env = { ...process.env };
  if (rawRegistry === null) delete env.WAREHOUSE_API_KEYS;
  else env.WAREHOUSE_API_KEYS = rawRegistry;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', "require('./src/server.js')"], {
      cwd: SERVICE_ROOT,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stderr }));
  });
}

function diagnostics(stderr) {
  return stderr.split('\n').filter((line) => line.includes(DIAGNOSTIC_PREFIX));
}

test('reports an unusable registry at startup and still exits successfully', async () => {
  const malformed = await bootServer('warehouse-a,warehouse-b:token-b');
  assert.equal(malformed.code, 0);
  const malformedLines = diagnostics(malformed.stderr);
  assert.equal(malformedLines.length, 1);
  assert.match(malformedLines[0], /entry 1 has no ':' separator/);
  assert.match(malformedLines[0], /no credential is accepted until this is corrected/);

  // A caller id written with its own ':' is read back as a prefix plus a token, which is
  // reported as the ambiguity it is.
  const ambiguous = await bootServer('ware:house-a:token-x');
  assert.equal(ambiguous.code, 0);
  const ambiguousLines = diagnostics(ambiguous.stderr);
  assert.equal(ambiguousLines.length, 1);
  assert.match(ambiguousLines[0], /token for caller 'ware' contains ':'/);

  // A value that holds something but yields no usable entry must not pass for the deliberately
  // empty registry, which logs nothing.
  const unusable = await bootServer(' ,, , ,');
  assert.equal(unusable.code, 0);
  const unusableLines = diagnostics(unusable.stderr);
  assert.equal(unusableLines.length, 1);
  assert.match(unusableLines[0], /no usable callerId:token entry was found/);
});

test('logs nothing for a usable or absent registry and never logs a token value', async () => {
  for (const raw of [VALID_REGISTRY, '', null]) {
    const quiet = await bootServer(raw);
    assert.equal(quiet.code, 0, JSON.stringify(raw));
    assert.deepEqual(diagnostics(quiet.stderr), [], JSON.stringify(raw));
  }

  const secret = 's3cr3t-tok en';
  const whitespaceToken = await bootServer(`warehouse-a:${secret},warehouse-b:token-b`);
  assert.equal(whitespaceToken.code, 0);
  assert.equal(diagnostics(whitespaceToken.stderr).length, 1);
  assert.equal(whitespaceToken.stderr.includes('s3cr3t'), false);

  const nonAsciiSecret = 'caf3-s3cr3t-\u00e9';
  const nonAsciiToken = await bootServer(`warehouse-a:${nonAsciiSecret},warehouse-b:token-b`);
  assert.equal(nonAsciiToken.code, 0);
  assert.equal(diagnostics(nonAsciiToken.stderr).length, 1);
  assert.equal(nonAsciiToken.stderr.includes('caf3-s3cr3t'), false);
});
