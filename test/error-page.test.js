const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');

// The error environment is a property of the process src/index.js starts, not of the app module, so it
// is observable only from outside: this file spawns the entrypoint and asserts what an anonymous
// caller is served when the JSON parser refuses a body or when no route matches. Nothing under src/
// is required here, so no assertion can be satisfied by an app object this process configured for
// itself, and the pages inspected are the ones a caller actually receives.
const SERVICE_ROOT = path.join(__dirname, '..');
const ENTRY = path.join(SERVICE_ROOT, 'src', 'index.js');

// Each bound belongs to the wait it is named after: readiness as a whole, the pause between attempts,
// the grace SIGTERM gets before SIGKILL, one request, and a backstop above every internal worst case
// so it can never pre-empt a bounded failure that reports its own cause.
const READY_TIMEOUT_MS = 10000;
const POLL_INTERVAL_MS = 100;
const STOP_TIMEOUT_MS = 5000;
const REQUEST_TIMEOUT_MS = 5000;
const TEST_TIMEOUT_MS = 60000;

// Every variable that decides the child's error environment, its transport or its request budgets.
// NODE_ENV is deleted rather than stated, because the property under test is that src/index.js
// establishes the error environment itself: a value set here would assert this file's own setting
// instead of that default. src/index.js chooses http or https from the TLS_* pair, and src/security.js
// reads the limiter settings and the hop count when it is required, so an ambient value inherited from
// the shell would otherwise decide what a case observes.
const CHILD_DECIDED_VARIABLES = [
  'NODE_ENV',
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

// The parent reserves a free port and hands it over, closing the probe first so the child cannot be
// handed a port this process still holds: the child is addressed over loopback TCP, so the port has to
// be one the parent chose and can name.
function reservePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

async function spawnService() {
  const port = await reservePort();
  // The limiter bounds are stated rather than inherited, at the values src/security.js documents as its
  // defaults: a global 1000 per minute and 300 per minute on the credential routes, both far above the
  // handful of requests this file makes, so no case can be answered by a 429 instead of the refusal it
  // asserts.
  const child = spawn(process.execPath, [ENTRY], {
    cwd: SERVICE_ROOT,
    env: childEnv({
      PORT: String(port),
      RATE_LIMIT_WINDOW_MS: '60000',
      RATE_LIMIT_MAX: '1000',
      RATE_LIMIT_AUTH_WINDOW_MS: '60000',
      RATE_LIMIT_AUTH_MAX: '300',
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  // Both pipes are drained into one buffer: an unread pipe blocks the child once full, and the buffer is
  // what turns a failed start into a diagnosable error instead of a bare timeout.
  let output = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    output += chunk;
  });
  child.stderr.on('data', (chunk) => {
    output += chunk;
  });
  // A spawn failure emits 'error' and never 'exit', so it records the reason and aborts the wait:
  // polling on would spend the whole deadline on a process that was never started.
  let spawnError = null;
  const stopWaiting = new AbortController();
  child.on('error', (error) => {
    spawnError = error;
    output += `spawn error: ${error.message}\n`;
    stopWaiting.abort();
  });

  return {
    child,
    port,
    output: () => output,
    spawnError: () => spawnError,
    stopWaiting,
  };
}

async function waitForReady(service) {
  const { child, port } = service;
  // The deadline error carries the last reason seen, so a listener answering something other than 200
  // is distinguishable from a start that was merely slow.
  let lastFailure = 'no attempt completed';
  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const spawnError = service.spawnError();
    if (spawnError !== null) {
      throw new Error(
        `service could not be spawned on port ${port}: ${spawnError.message}\n${service.output()}`,
      );
    }
    // A child killed by a signal leaves exitCode null, so both fields are checked and the error names
    // whichever of the two ended the child.
    if (child.exitCode !== null || child.signalCode !== null) {
      const endedBy =
        child.signalCode === null ? `code ${child.exitCode}` : `signal ${child.signalCode}`;
      throw new Error(
        `service exited with ${endedBy} before becoming ready on port ${port}\n${service.output()}`,
      );
    }
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`, {
        // The attempt takes what is left of the readiness budget, so a socket that connects but never
        // answers cannot push the wait past the deadline.
        signal: AbortSignal.any([
          service.stopWaiting.signal,
          AbortSignal.timeout(
            Math.min(REQUEST_TIMEOUT_MS, Math.max(deadline - Date.now(), 1)),
          ),
        ]),
      });
      const body = await response.text();
      if (response.status === 200) return service;
      lastFailure = `GET /health responded ${response.status}: ${body}`;
    } catch (error) {
      // A refused or abandoned attempt while the listener is still binding: poll again.
      lastFailure = `GET /health failed: ${error.message}`;
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }

  child.kill('SIGKILL');
  throw new Error(
    `service did not become ready on port ${port} within ${READY_TIMEOUT_MS} ms\n` +
      `last attempt: ${lastFailure}\n${service.output()}`,
  );
}

async function startService() {
  const service = await spawnService();
  try {
    return await waitForReady(service);
  } catch (error) {
    // A start that failed still leaves a process behind when it died between two polls, and the caller
    // never receives the handle it would need to stop it.
    await stopService(service.child);
    throw error;
  }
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
    // The child can exit between the guard above and the listener registration, and a missed 'exit'
    // event would never fire again.
    if (child.exitCode !== null || child.signalCode !== null) {
      clearTimeout(escalate);
      resolve();
    }
  });
}

// What a page carrying a development stack trace holds and a hardened one cannot. The literal `Error`
// that every one of these pages contains is Express's own `<title>Error</title>`, present in both
// environments, so the exception marker here is the rendered first line of a stack — `SomeError: …`,
// a class name followed by its message — which no page headed only by a status reason carries.
const DISCLOSURE_MARKERS = [
  'node_modules',
  'at ',
  'Error:',
  SERVICE_ROOT,
  'SyntaxError',
  'PayloadTooLargeError',
  'UnsupportedMediaTypeError',
];

// Express's final handler writes this policy on the HTML page itself, narrower than helmet's on every
// other response and the reason the page is inert whatever it ends up carrying.
const EXPECTED_CONTENT_SECURITY_POLICY = "default-src 'none'";

// The declared `100kb` bound is 102,400 bytes, so this body is over it by enough that no framing of the
// JSON changes the outcome.
function overBoundBody() {
  return JSON.stringify({ sku: 'SKU-OVERSIZED', name: 'Widget', quantity: 1, pad: 'x'.repeat(110000) });
}

// One case per refusal the final handler writes: each names the status, the reason phrase the page has
// to carry, and the request that provokes it. They differ only in that input, so they are one
// parameterised case rather than four.
const CASES = [
  {
    name: 'a body that is not valid JSON answers 400 without disclosing the stack',
    status: 400,
    reason: 'Bad Request',
    request: {
      method: 'POST',
      path: '/inventory',
      headers: { 'content-type': 'application/json' },
      body: '{not json',
    },
  },
  {
    name: 'a body over the declared 100kb bound answers 413 without disclosing the stack',
    status: 413,
    reason: 'Payload Too Large',
    request: {
      method: 'POST',
      path: '/inventory',
      headers: { 'content-type': 'application/json' },
      body: overBoundBody(),
    },
  },
  {
    name: 'an undecodable Content-Encoding answers 415 without disclosing the stack',
    status: 415,
    reason: 'Unsupported Media Type',
    request: {
      method: 'POST',
      path: '/inventory',
      headers: { 'content-type': 'application/json', 'content-encoding': 'br' },
      body: '{"sku":"SKU-ENCODING"}',
    },
  },
  {
    name: "the router's own 404 answers without disclosing the stack",
    status: 404,
    reason: 'Cannot GET /no-such-route',
    request: { method: 'GET', path: '/no-such-route' },
  },
];

// One listener serves every case: the four refusals are independent requests, and a single start keeps
// the file inside one port reservation and one process.
test('serves a hardened error page for parser refusals and unknown routes',
  { timeout: TEST_TIMEOUT_MS },
  async (t) => {
    const service = await startService();
    try {
      for (const expected of CASES) {
        await t.test(expected.name, async () => {
          const response = await fetch(`http://127.0.0.1:${service.port}${expected.request.path}`, {
            method: expected.request.method,
            headers: expected.request.headers,
            body: expected.request.body,
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          });
          const page = await response.text();

          assert.equal(
            response.status,
            expected.status,
            `${expected.request.method} ${expected.request.path} answered ${response.status}: ${page}`,
          );
          // The page is kept as the refusal's body — only what it says about the server changes.
          assert.match(
            response.headers.get('content-type') || '',
            /^text\/html/,
            `the refusal is not the final handler's HTML page: ${response.headers.get('content-type')}`,
          );
          assert.equal(
            response.headers.get('content-security-policy'),
            EXPECTED_CONTENT_SECURITY_POLICY,
            "the page does not carry the final handler's own content-security-policy",
          );
          // The status and its short reason are all the page may say, so the reason has to be there:
          // a page that dropped the message as well would satisfy an absence-only assertion.
          assert.equal(
            page.includes(expected.reason),
            true,
            `the page does not carry the status reason ${JSON.stringify(expected.reason)}: ${page}`,
          );
          for (const marker of DISCLOSURE_MARKERS) {
            assert.equal(
              page.includes(marker),
              false,
              `the page discloses ${JSON.stringify(marker)}: ${page}`,
            );
          }
        });
      }
    } finally {
      await stopService(service.child);
    }
  });
