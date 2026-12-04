const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');

// A zero request budget is a configuration an operator chooses, and the guarantee this file asserts
// is about what the process prints rather than about a value handed to a limiter: express-rate-limit
// raises its max-zero warning on stderr while it serves the first request through that limiter, so
// the observation has to come from outside the process that never writes it. This file therefore
// spawns src/index.js the way the runbook launches it, addresses it over loopback, and reads the
// request it answers and the output it printed together. Nothing under src/ is required here, and no
// internal counter, timing or mock stands in for an observation.
//
// The control case is why a second process is spawned at all: a suppression broad enough to silence
// every one of the package's checks would silence the limiter that is meant to work, so the same
// assertions are made against a bound of 1000, which must serve the request and stay just as quiet.
const SERVICE_ROOT = path.join(__dirname, '..');
const ENTRY = path.join(SERVICE_ROOT, 'src', 'index.js');

// Each bound belongs to the wait it is named after: readiness as a whole, the pause between
// attempts, the grace SIGTERM gets before SIGKILL, one readiness attempt, one HTTP request, the quiet
// period the child's output has to hold before it counts as settled, the deadline above that quiet
// period, and a backstop above every internal worst case so it can never pre-empt a bounded failure
// that reports its own cause.
const READY_TIMEOUT_MS = 10000;
const POLL_INTERVAL_MS = 100;
const STOP_TIMEOUT_MS = 5000;
const READY_ATTEMPT_TIMEOUT_MS = 2000;
const REQUEST_TIMEOUT_MS = 5000;
const OUTPUT_QUIET_MS = 500;
const OUTPUT_SETTLE_TIMEOUT_MS = 5000;
const TEST_TIMEOUT_MS = 60000;

const HEALTH_BODY = { status: 'ok' };
const TOO_MANY_REQUESTS = { error: 'too many requests' };
// The policy segment the draft-8 RateLimit member opens with, `<limit>-in-<window>`, which is the
// pair the operator configured rather than anything the run happened to count: the members that
// follow it carry a remaining count and a reset time, and neither is asserted here.
const ZERO_LIMIT_POLICY = '"0-in-1min"';
const SERVED_LIMIT_POLICY = '"1000-in-1min"';
// Every spelling of the warning a zero limit would raise: the code it is thrown with, the class it is
// thrown as, and the help URL that class appends. One of them appearing fails the case, so a future
// change to any single one of them is still caught by the other two.
const MAX_ZERO_WARNING_MARKERS = [
  'WRN_ERL_MAX_ZERO',
  'ChangeWarning',
  'express-rate-limit.github.io',
];
// Every variable that decides the child's transport, its request budget or the error page the
// framework writes: src/index.js chooses between http and https from the TLS_* pair, src/security.js
// reads the limiter settings and the proxy hop count when it is required, and NODE_ENV is stripped so
// the child starts in the state the runbook documents — nothing set but what the case states. The
// child inherits this process's environment, so a value left set in the shell would otherwise decide
// what a case observes: an ambient TLS pair moves the child to HTTPS, an ambient RATE_LIMIT_MAX
// answers with a bound the case did not configure, and an inherited hop count changes the key the
// limiter counts against. They are removed here and then either stated by the case or left at the
// default src/security.js documents.
const CHILD_DECIDED_VARIABLES = [
  'NODE_ENV',
  'TLS_CERT_FILE',
  'TLS_KEY_FILE',
  'TLS_KEY_PASSPHRASE',
  'TLS_ENABLED',
  'TRUST_PROXY_HOPS',
  'RATE_LIMIT_WINDOW_MS',
  'RATE_LIMIT_MAX',
  'RATE_LIMIT_AUTH_WINDOW_MS',
  'RATE_LIMIT_AUTH_MAX',
];

function childEnv(overrides) {
  const env = { ...process.env };
  for (const name of CHILD_DECIDED_VARIABLES) delete env[name];
  return { ...env, ...overrides };
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// The parent reserves a free port and hands it over rather than letting the child pick one: the port
// is known before the child is spawned, so every case can address the service without reading its
// startup line. The probe is closed first, so the child cannot be handed a port this process still
// holds.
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

async function spawnService(env) {
  const port = await reservePort();
  const child = spawn(process.execPath, [ENTRY], {
    cwd: SERVICE_ROOT,
    env: childEnv({ ...env, PORT: String(port) }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  // Both pipes are drained into one buffer in the order the child wrote them: an unread pipe blocks
  // the child once full, and the buffer is both what the warning assertions read and what turns a
  // failed start into a diagnosable error instead of a bare timeout.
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

// One request whose response is read to the end before it is reported, so the caller inspects a
// status, a header set and a body rather than a promise. The bound is the caller's, because a
// readiness attempt has to fit inside what is left of the readiness budget.
async function readResponse(port, requestPath, signal) {
  const response = await fetch(`http://127.0.0.1:${port}${requestPath}`, { signal });
  return { status: response.status, headers: response.headers, body: await response.text() };
}

// Readiness is any answer at all rather than a 200: the zero bound refuses the readiness request
// itself, and a refused request is as good a proof that the listener is up and the chain is mounted
// as a served one. The response the wait returns is therefore the first request the service handled,
// which is what the refusal case asserts on — the limiter is consulted on the very first request
// through it, so a warning it raises is raised while this one is answered.
async function waitForFirstResponse(service) {
  const { child, port } = service;
  // The deadline error carries the last reason seen, so a listener answering something unexpected is
  // distinguishable from a start that was merely slow.
  let lastFailure = 'no attempt completed';
  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const spawnError = service.spawnError();
    if (spawnError !== null) {
      throw new Error(
        `service could not be spawned on port ${port}: ${spawnError.message}\n${service.output()}`,
      );
    }
    // A child killed by a signal leaves exitCode null, so both fields are checked and the error
    // names whichever of the two ended the child.
    if (child.exitCode !== null || child.signalCode !== null) {
      const endedBy =
        child.signalCode === null ? `code ${child.exitCode}` : `signal ${child.signalCode}`;
      throw new Error(
        `service exited with ${endedBy} before becoming ready on port ${port}\n${service.output()}`,
      );
    }
    try {
      return await readResponse(
        port,
        '/health',
        // The attempt takes what is left of the readiness budget, so a socket that connects but
        // never answers cannot push the wait past the deadline.
        AbortSignal.any([
          service.stopWaiting.signal,
          AbortSignal.timeout(
            Math.min(READY_ATTEMPT_TIMEOUT_MS, Math.max(deadline - Date.now(), 1)),
          ),
        ]),
      );
    } catch (error) {
      // A refused or abandoned attempt while the listener is still binding: poll again.
      lastFailure = `GET /health failed: ${error.message}`;
    }
    await delay(POLL_INTERVAL_MS);
  }

  child.kill('SIGKILL');
  throw new Error(
    `service did not answer on port ${port} within ${READY_TIMEOUT_MS} ms\n` +
      `last attempt: ${lastFailure}\n${service.output()}`,
  );
}

async function startService(env) {
  const service = await spawnService(env);
  try {
    service.firstResponse = await waitForFirstResponse(service);
    return service;
  } catch (error) {
    // A start that failed still leaves a process behind when it died between two polls, and the
    // caller never receives the handle it would need to stop it.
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
    // The child can exit between the guard above and the listener registration, and a missed
    // 'exit' event would never fire again.
    if (child.exitCode !== null || child.signalCode !== null) {
      clearTimeout(escalate);
      resolve();
    }
  });
}

// What the warning needs in order to be caught is for the output to have stopped growing, not a
// fixed sleep: the package writes it while the request is handled, so once the child has been quiet
// for a whole quiet period there is nothing left of that request's writes to arrive. The deadline
// above the quiet period is why a child that keeps printing cannot hang the case, and the loop
// returns the buffer itself rather than a boolean so a failure can print what the child said.
async function settleOutput(service) {
  const deadline = Date.now() + OUTPUT_SETTLE_TIMEOUT_MS;
  let seen = service.output();
  let quietSince = Date.now();
  while (Date.now() < deadline) {
    await delay(POLL_INTERVAL_MS);
    const current = service.output();
    if (current !== seen) {
      seen = current;
      quietSince = Date.now();
      continue;
    }
    if (Date.now() - quietSince >= OUTPUT_QUIET_MS) break;
  }
  return service.output();
}

// The absence of a warning is only meaningful if the capture worked, so the buffer has to hold at
// least the startup line before the warning markers are read out of it. The text of that line is not
// asserted: this file is not its contract.
function assertNoMaxZeroWarning(service, label) {
  const output = service.output();
  assert.notEqual(
    output.trim(),
    '',
    `${label}: the child printed nothing at all, so an absent warning cannot be told from a capture ` +
      'that never worked',
  );
  for (const marker of MAX_ZERO_WARNING_MARKERS) {
    assert.equal(
      output.includes(marker),
      false,
      `${label}: the child printed ${marker}, so a zero bound still reads to an operator as a crash\n` +
        output,
    );
  }
}

test('refuses every request when the bound is zero',
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    let service = null;
    try {
      service = await startService({ RATE_LIMIT_MAX: '0' });

      // The first request is the one the bound covers — every route is under the global bound — so a
      // zero refuses it exactly as it refuses the thousandth: the bound is a closed door rather than a
      // control that is switched off.
      const { firstResponse: response } = service;
      assert.equal(
        response.status,
        429,
        `GET /health under a zero bound answered ${response.status}: ${response.body}`,
      );
      assert.deepEqual(
        JSON.parse(response.body),
        TOO_MANY_REQUESTS,
        `GET /health under a zero bound answered ${response.body}`,
      );
      const retryAfter = response.headers.get('retry-after');
      assert.notEqual(retryAfter, null, 'the refusal carries no Retry-After header');
      const seconds = Number(retryAfter);
      assert.equal(Number.isInteger(seconds), true, `Retry-After is not a whole number: ${retryAfter}`);
      assert.equal(seconds >= 1, true, `Retry-After is below one second: ${retryAfter}`);
      // The draft-8 members name the configured pair, so the refusal is attributable to the bound the
      // operator set rather than to some other limiter in the chain.
      const rateLimit = response.headers.get('ratelimit');
      assert.notEqual(rateLimit, null, 'the refusal carries no RateLimit header');
      assert.match(rateLimit, new RegExp(ZERO_LIMIT_POLICY), `RateLimit is ${rateLimit}`);
      const policy = response.headers.get('ratelimit-policy');
      assert.notEqual(policy, null, 'the refusal carries no RateLimit-Policy header');
      assert.notEqual(policy.trim(), '', 'the refusal carries an empty RateLimit-Policy header');
    } finally {
      if (service !== null) await stopService(service.child);
    }
  });

test('prints no max-zero warning for a deliberately zero bound',
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    let service = null;
    try {
      service = await startService({ RATE_LIMIT_MAX: '0' });
      // The request that was just answered and refused is the one that would have raised the warning,
      // so the output is read only once it has settled.
      await settleOutput(service);
      assertNoMaxZeroWarning(service, 'zero bound');
    } finally {
      if (service !== null) await stopService(service.child);
    }
  });

// The control: the suppression is scoped to a count of zero, so a configured bound above it must
// still admit its requests and must print neither the max-zero warning nor anything else new.
test('serves requests and stays quiet when the bound is above zero',
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    let service = null;
    try {
      service = await startService({ RATE_LIMIT_MAX: '1000' });

      const { firstResponse: response } = service;
      assert.equal(
        response.status,
        200,
        `GET /health under a bound of 1000 answered ${response.status}: ${response.body}`,
      );
      assert.deepEqual(JSON.parse(response.body), HEALTH_BODY, `GET /health body: ${response.body}`);
      const rateLimit = response.headers.get('ratelimit');
      assert.notEqual(rateLimit, null, 'the response carries no RateLimit header');
      assert.match(rateLimit, new RegExp(SERVED_LIMIT_POLICY), `RateLimit is ${rateLimit}`);

      await settleOutput(service);
      assertNoMaxZeroWarning(service, 'bound of 1000');
    } finally {
      if (service !== null) await stopService(service.child);
    }
  });
