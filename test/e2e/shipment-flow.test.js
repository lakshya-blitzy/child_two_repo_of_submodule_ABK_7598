const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');

// End-to-end contract: the service runs as its own process and is addressed over loopback
// TCP, so this file never requires anything under src/. Binding app.listen in-process would
// keep this file at the integration level test/routes.test.js already covers.
const SERVICE_ROOT = path.join(__dirname, '..', '..');
const ENTRY = path.join(SERVICE_ROOT, 'src', 'index.js');
const READY_TIMEOUT_MS = 10000;
const POLL_INTERVAL_MS = 100;
const STOP_TIMEOUT_MS = 5000;
// Each attempt and each request carries its own bound, so a connection that is accepted but
// never answered cannot outlive the wait it belongs to.
const READY_ATTEMPT_TIMEOUT_MS = 2000;
const REQUEST_TIMEOUT_MS = 5000;
// Above the internal worst case (10 s readiness + five 5 s requests + 5 s teardown), so this
// backstop can never pre-empt a bounded failure that reports its own cause.
const TEST_TIMEOUT_MS = 60000;
// The service verifies every shipment operation against the caller registry it reads from its
// own environment, so the harness provisions a throwaway entry and presents the matching
// bearer token on the three shipment requests. The tokens are test-only values.
const API_KEYS = 'warehouse-a:token-a,warehouse-b:token-b';
const AUTH_HEADERS = { authorization: 'Bearer token-a' };

// Every variable that decides the child's transport or its request budgets: src/index.js chooses
// between http and https from the TLS_* pair, and src/security.js reads the limiter settings and
// the proxy hop count when it is required. This journey asserts the shipment contract over
// cleartext, so both are decided here rather than by whatever the shell exports — an ambient TLS
// pair would move the child to HTTPS and fail every plaintext request, and a low RATE_LIMIT_MAX
// would turn the journey into 429s. They are stripped, then set deliberately by startService.
const CHILD_DECIDED_VARIABLES = [
  'TLS_CERT_FILE',
  'TLS_KEY_FILE',
  'TLS_KEY_PASSPHRASE',
  'TLS_ENABLED',
  'RATE_LIMIT_WINDOW_MS',
  'RATE_LIMIT_MAX',
  'RATE_LIMIT_AUTH_WINDOW_MS',
  'RATE_LIMIT_AUTH_MAX',
  'TRUST_PROXY_HOPS',
];

function childEnv(overrides) {
  const env = { ...process.env };
  for (const name of CHILD_DECIDED_VARIABLES) delete env[name];
  return { ...env, ...overrides };
}

async function startService() {
  // The parent reserves a free port and hands it over rather than letting the child pick one: the
  // port is known before the child is spawned, so the journey can address the service without
  // reading its startup line. The probe is closed first, so the child cannot be handed a port this
  // process still holds.
  const port = await new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port: reserved } = probe.address();
      probe.close(() => resolve(reserved));
    });
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  // The limiter bounds are stated rather than inherited, at the values src/security.js documents as
  // its defaults: a global 1000 per minute and 300 per minute on the credential routes, both far
  // above the handful of requests this journey makes, so it can never be throttled by its own run.
  const child = spawn(process.execPath, [ENTRY], {
    cwd: SERVICE_ROOT,
    env: childEnv({
      PORT: String(port),
      WAREHOUSE_API_KEYS: API_KEYS,
      RATE_LIMIT_WINDOW_MS: '60000',
      RATE_LIMIT_MAX: '1000',
      RATE_LIMIT_AUTH_WINDOW_MS: '60000',
      RATE_LIMIT_AUTH_MAX: '300',
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  // Both pipes are drained into one buffer: an unread pipe blocks the child once full, and
  // the buffer is what turns a failed start into a diagnosable error instead of a timeout.
  let output = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    output += chunk;
  });
  child.stderr.on('data', (chunk) => {
    output += chunk;
  });
  // A spawn failure emits 'error' and never 'exit', so it records the reason and aborts the
  // wait: polling on would spend the whole deadline on a process that was never started.
  let spawnError = null;
  const stopWaiting = new AbortController();
  child.on('error', (error) => {
    spawnError = error;
    output += `spawn error: ${error.message}\n`;
    stopWaiting.abort();
  });

  // The deadline error carries the last reason seen, so a health endpoint answering 500 is
  // distinguishable from a start that was merely slow.
  let lastFailure = 'no attempt completed';
  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (spawnError !== null) {
      throw new Error(
        `service could not be spawned on port ${port}: ${spawnError.message}\n${output}`,
      );
    }
    // A child killed by a signal leaves exitCode null, so both fields are checked, as in
    // stopService, and the error names whichever of the two ended the child.
    if (child.exitCode !== null || child.signalCode !== null) {
      const endedBy =
        child.signalCode === null ? `code ${child.exitCode}` : `signal ${child.signalCode}`;
      throw new Error(
        `service exited with ${endedBy} before becoming ready on port ${port}\n${output}`,
      );
    }
    try {
      const response = await fetch(`${baseUrl}/health`, {
        // The attempt takes what is left of the readiness budget, so a socket that connects
        // but never answers cannot push the wait past the 10 s deadline.
        signal: AbortSignal.any([
          stopWaiting.signal,
          AbortSignal.timeout(
            Math.min(READY_ATTEMPT_TIMEOUT_MS, Math.max(deadline - Date.now(), 1)),
          ),
        ]),
      });
      if (response.status === 200) {
        // Released here rather than left to the connection pool, which would hold the socket
        // until teardown kills the child.
        await response.body?.cancel();
        return { child, baseUrl };
      }
      lastFailure = `GET /health responded ${response.status}: ${await response.text()}`;
    } catch (error) {
      // A refused or abandoned attempt while the listener is still binding: poll again.
      lastFailure = `GET /health failed: ${error.message}`;
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }

  child.kill('SIGKILL');
  throw new Error(
    `service did not become ready on port ${port} within ${READY_TIMEOUT_MS} ms\n` +
      `last attempt: ${lastFailure}\n${output}`,
  );
}

// src/index.js installs no signal handler, so SIGTERM ends the process and releases the port.
async function stopService(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;

  await new Promise((resolve) => {
    const escalate = setTimeout(() => child.kill('SIGKILL'), STOP_TIMEOUT_MS);
    child.once('exit', () => {
      clearTimeout(escalate);
      resolve();
    });
    child.kill('SIGTERM');
    // The child can exit between the guard above and the listener registration, and a
    // missed 'exit' event would never fire again.
    if (child.exitCode !== null || child.signalCode !== null) {
      clearTimeout(escalate);
      resolve();
    }
  });
}

test('operator receives stock, reserves it in a shipment, dispatches it and reads both back',
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    const { child, baseUrl } = await startService();

    try {
      const intakeResponse = await fetch(`${baseUrl}/inventory`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sku: 'SKU-1', name: 'Widget', quantity: 10 }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      }).catch((error) => {
        throw new Error(`POST /inventory failed: ${error.message}`, { cause: error });
      });
      const intakeBody = await intakeResponse.text();
      assert.equal(
        intakeResponse.status,
        201,
        `POST /inventory returned ${intakeResponse.status}: ${intakeBody}`,
      );
      assert.deepEqual(
        JSON.parse(intakeBody),
        {
          sku: 'SKU-1',
          name: 'Widget',
          quantity: 10,
          reorderLevel: 5,
        },
        `POST /inventory stored item: ${intakeBody}`,
      );

      const shipmentResponse = await fetch(`${baseUrl}/shipments`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...AUTH_HEADERS },
        body: JSON.stringify({ sku: 'SKU-1', quantity: 4, destination: 'Berlin' }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      }).catch((error) => {
        throw new Error(`POST /shipments failed: ${error.message}`, { cause: error });
      });
      const shipmentBody = await shipmentResponse.text();
      assert.equal(
        shipmentResponse.status,
        201,
        `POST /shipments returned ${shipmentResponse.status}: ${shipmentBody}`,
      );
      const shipment = JSON.parse(shipmentBody);
      assert.match(
        shipment.id,
        /^SHP-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
        `POST /shipments shipment id: ${shipmentBody}`,
      );
      assert.equal(shipment.status, 'created', `POST /shipments initial status: ${shipmentBody}`);
      assert.equal(
        'owner' in shipment,
        false,
        `POST /shipments must not expose the internal owner: ${shipmentBody}`,
      );

      const dispatchUrl = `${baseUrl}/shipments/${shipment.id}/dispatch`;
      const dispatchResponse = await fetch(dispatchUrl, {
        method: 'POST',
        headers: { ...AUTH_HEADERS },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      }).catch((error) => {
        throw new Error(
          `POST /shipments/${shipment.id}/dispatch failed: ${error.message}`,
          { cause: error },
        );
      });
      const dispatchBody = await dispatchResponse.text();
      assert.equal(
        dispatchResponse.status,
        200,
        `POST /shipments/${shipment.id}/dispatch returned ${dispatchResponse.status}: ${dispatchBody}`,
      );
      const dispatched = JSON.parse(dispatchBody);
      assert.equal(dispatched.status, 'dispatched', `dispatch response status: ${dispatchBody}`);
      assert.equal(dispatched.carrier, 'standard', `dispatch response carrier: ${dispatchBody}`);

      const shipmentReadResponse = await fetch(`${baseUrl}/shipments/${shipment.id}`, {
        headers: { ...AUTH_HEADERS },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      }).catch((error) => {
        throw new Error(`GET /shipments/${shipment.id} failed: ${error.message}`, { cause: error });
      });
      const shipmentReadBody = await shipmentReadResponse.text();
      assert.equal(
        shipmentReadResponse.status,
        200,
        `GET /shipments/${shipment.id} returned ${shipmentReadResponse.status}: ${shipmentReadBody}`,
      );
      const persistedShipment = JSON.parse(shipmentReadBody);
      assert.equal(persistedShipment.status, 'dispatched', `read-back status: ${shipmentReadBody}`);
      assert.equal(persistedShipment.carrier, 'standard', `read-back carrier: ${shipmentReadBody}`);

      const inventoryResponse = await fetch(`${baseUrl}/inventory`, {
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      }).catch((error) => {
        throw new Error(`GET /inventory failed: ${error.message}`, { cause: error });
      });
      const inventoryBody = await inventoryResponse.text();
      assert.equal(
        inventoryResponse.status,
        200,
        `GET /inventory returned ${inventoryResponse.status}: ${inventoryBody}`,
      );
      const items = JSON.parse(inventoryBody);
      assert.equal(items.length, 1, `GET /inventory item count: ${inventoryBody}`);
      assert.equal(items[0].sku, 'SKU-1', `GET /inventory item sku: ${inventoryBody}`);
      assert.equal(items[0].quantity, 6, `GET /inventory remaining quantity: ${inventoryBody}`);
    } finally {
      await stopService(child);
    }
  });
