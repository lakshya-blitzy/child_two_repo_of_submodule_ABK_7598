const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');

// PORT decides where the listener binds, so it is only observable from outside the process that
// serves it: this file spawns src/index.js as its own process and asserts what an operator sees. For
// a value that is not a port it must be a process that stops and names PORT rather than one that
// starts, prints a listening line and answers no client at all; for a value of 0 it must be a startup
// line naming the port the kernel actually bound, reachable on that port. Nothing under src/ is
// required here, and no internal value stands in for an observation.
const SERVICE_ROOT = path.join(__dirname, '..');
const ENTRY = path.join(SERVICE_ROOT, 'src', 'index.js');

// Each bound belongs to the wait it is named after: the poll for the listening line, the pause
// between attempts, the grace SIGTERM gets before SIGKILL, one HTTP request, and a backstop above
// every internal worst case so it can never pre-empt a bounded failure that reports its own cause.
const READY_TIMEOUT_MS = 10000;
const POLL_INTERVAL_MS = 100;
const STOP_TIMEOUT_MS = 5000;
const REQUEST_TIMEOUT_MS = 5000;
const TEST_TIMEOUT_MS = 60000;

// The one line src/index.js prints once its listener is bound, and the body GET /health answers: the
// line is how a case reads back the port the process serves on, and the response is how it proves
// something is listening there rather than merely being printed.
const STARTUP_LINE = /warehouse API listening on (\d+)/;
const HEALTH_BODY = { status: 'ok' };

// Every variable that decides what the child under test does besides its port: src/index.js chooses
// between http and https from the TLS_* pair and establishes NODE_ENV itself, and src/security.js
// reads the limiter settings and the proxy hop count when it is required. The child inherits this
// process's environment, so a value left in the shell would otherwise decide what a case observes —
// an ambient TLS pair moves the child to HTTPS and the probe below never connects, a NODE_ENV from
// the shell would be honoured rather than established, and a low RATE_LIMIT_MAX answers the health
// request with 429 instead of the body asserted here. They are stripped, then either stated by the
// case or left at the default the source documents. PORT is stripped for the same reason and always
// stated by the case, which is the value under test here.
const CHILD_DECIDED_VARIABLES = [
  'PORT',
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

// The parent reserves a free port and hands it over rather than letting the child pick one: the port
// is known before the child is spawned, so the case can address the service without reading its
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

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// The child under test, with both pipes drained into one buffer: an unread pipe blocks the child once
// full, and the buffer is what turns a failed start into a diagnosable error instead of a bare
// timeout. stdout and stderr are also kept apart, because a refusal has to be readable on the stream
// an operator watches for errors rather than merely somewhere in the output.
async function spawnService(env) {
  const child = spawn(process.execPath, [ENTRY], {
    cwd: SERVICE_ROOT,
    env: childEnv(env),
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  // A spawn failure emits 'error' and never 'exit', so it records the reason: polling on would spend
  // the whole deadline on a process that was never started.
  let spawnError = null;
  child.on('error', (error) => {
    spawnError = error;
    stderr += `spawn error: ${error.message}\n`;
  });

  return {
    child,
    output: () => stdout + stderr,
    stderr: () => stderr,
    spawnError: () => spawnError,
  };
}

// The listening line is printed from the callback the bind completes in, so reading the port it names
// is a bounded poll rather than a single check: the line arrives once the kernel has bound the socket,
// which is a moment after the process started. A child that exited first is reported as such, since
// that is a different defect from a child that printed nothing.
async function waitForStartupPort(service) {
  const { child } = service;
  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const match = STARTUP_LINE.exec(service.output());
    if (match !== null) return Number(match[1]);
    const spawnError = service.spawnError();
    if (spawnError !== null) {
      throw new Error(`service could not be spawned: ${spawnError.message}\n${service.output()}`);
    }
    // A child killed by a signal leaves exitCode null, so both fields are checked and the error names
    // whichever of the two ended the child.
    if (child.exitCode !== null || child.signalCode !== null) {
      const endedBy =
        child.signalCode === null ? `code ${child.exitCode}` : `signal ${child.signalCode}`;
      throw new Error(
        `service exited with ${endedBy} before printing a listening line\n${service.output()}`,
      );
    }
    await delay(POLL_INTERVAL_MS);
  }

  child.kill('SIGKILL');
  throw new Error(
    `service printed no listening line within ${READY_TIMEOUT_MS} ms\n${service.output()}`,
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
    // The child can exit between the guard above and the listener registration, and a missed 'exit'
    // event would never fire again.
    if (child.exitCode !== null || child.signalCode !== null) {
      clearTimeout(escalate);
      resolve();
    }
  });
}

// The refusal cases assert an exit rather than a response, so they wait on the process itself. A child
// still running when the bound elapses is the defect those cases exist to catch — a value that is
// not a port, accepted and served as something else — so it is killed and reported with everything
// it printed.
function waitForExit(service, timeoutMs) {
  const { child } = service;
  return new Promise((resolve, reject) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }
    const bound = setTimeout(() => {
      child.kill('SIGKILL');
      reject(
        new Error(
          `service was still running after ${timeoutMs} ms instead of stopping on a value that is ` +
            `not a port\n${service.output()}`,
        ),
      );
    }, timeoutMs);
    child.once('error', (error) => {
      clearTimeout(bound);
      reject(new Error(`service could not be spawned: ${error.message}\n${service.output()}`));
    });
    child.once('exit', () => {
      clearTimeout(bound);
      resolve();
    });
  });
}

// One request to the port the child reported. The bound is the request's own, so a listener that
// accepts the connection and never answers cannot outlive the case it belongs to.
async function getHealth(port) {
  const response = await fetch(`http://127.0.0.1:${port}/health`, {
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  return { status: response.status, body: await response.json() };
}

// The values that are not ports, and what each would leave behind if it reached listen() instead of
// stopping the process. They differ only in the value and in that artefact, so they are one
// parameterised case per entry rather than one case each.
const NOT_A_PORT = [
  // A string that is not a number. Node reads it as the path of a Unix-domain socket, so the defect
  // this case exists to catch creates a socket file named after the value inside the service
  // directory and serves no TCP client at all.
  { value: 'abc', socketPath: path.join(SERVICE_ROOT, 'abc') },
  // A whole number above the 16-bit range: listen() rejects it with an uncaught
  // ERR_SOCKET_BAD_PORT, so the defect leaves no file behind but still ends the process with a stack
  // trace that names no variable the operator can act on.
  { value: '70000', socketPath: null },
];

for (const { value, socketPath } of NOT_A_PORT) {
  test(`refuses to start when PORT is ${value}`,
    { timeout: TEST_TIMEOUT_MS },
    async () => {
      // A socket file that an earlier run of the defective code left behind has no place in the
      // checkout, so the case asserts the path is clear before it starts; whatever this run creates is
      // removed again before the final assertion reports.
      if (socketPath !== null) {
        assert.equal(
          fs.existsSync(socketPath),
          false,
          `${socketPath} already exists before this case ran`,
        );
      }

      const service = await spawnService({ PORT: value });
      // What the defect this case exists to catch would leave in the directory the service was started
      // from. It is read and removed in the finally block, so the checkout is left clean whether the
      // case passes or fails.
      let leftBehind = false;
      try {
        await waitForExit(service, READY_TIMEOUT_MS);

        const { child } = service;
        // It exited on its own: a signal would mean the bound killed it, which proves nothing about
        // whether the value was refused.
        assert.equal(
          child.signalCode,
          null,
          `service was ended by signal ${child.signalCode} instead of stopping on its own`,
        );
        assert.notEqual(
          child.exitCode,
          0,
          `service exited 0 on PORT=${value}\n${service.output()}`,
        );
        // The message has to name the setting, so an operator can fix it without reading the source —
        // the same requirement the half-configured TLS pair meets.
        assert.match(
          service.stderr(),
          /\bPORT\b/,
          `the exit message on stderr does not name PORT\n${service.output()}`,
        );
        // And the listener was never created: a listening line would mean the value reached listen()
        // and the process reported itself ready while serving nobody.
        assert.equal(
          STARTUP_LINE.test(service.output()),
          false,
          `service reported a listening line on PORT=${value}\n${service.output()}`,
        );
      } finally {
        await stopService(service.child);
        if (socketPath !== null) {
          leftBehind = fs.existsSync(socketPath);
          if (leftBehind) fs.rmSync(socketPath, { force: true });
        }
      }

      // A socket file in the directory the service was started from is the artefact of the value
      // reaching listen() as a socket path, so it is asserted absent even though it was just removed.
      if (socketPath !== null) {
        assert.equal(
          leftBehind,
          false,
          `PORT=${value} created ${socketPath}: the value reached listen() as a socket path and the ` +
            'process served no TCP client',
        );
      }
    });
}

test('reports the port the kernel bound when PORT is 0',
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    let service = null;
    try {
      service = await spawnService({ PORT: '0' });
      // 0 is a request for a free port, so the value that was read says nothing about the one the
      // service serves on: only the bound socket can report it, and the startup line is where an
      // operator reads it back.
      const port = await waitForStartupPort(service);
      assert.ok(
        port > 0,
        `the startup line named ${port} instead of the ephemeral port the kernel bound\n` +
          service.output(),
      );
      assert.ok(
        port <= 65535,
        `the startup line named ${port}, which is not a port the kernel can bind\n` +
          service.output(),
      );

      const response = await getHealth(port);
      assert.equal(
        response.status,
        200,
        `GET /health on the reported port ${port} returned ${response.status}`,
      );
      assert.deepEqual(
        response.body,
        HEALTH_BODY,
        `GET /health body on port ${port}: ${JSON.stringify(response.body)}`,
      );
    } finally {
      if (service !== null) await stopService(service.child);
    }
  });

test('serves on the reserved port it was given and reports that same port',
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    const port = await reservePort();
    let service = null;
    try {
      service = await spawnService({ PORT: String(port) });
      // The control for the case above: a concrete port has to be both what the startup line names
      // and what a request reaches, so reading the line back and addressing the service agree.
      const reported = await waitForStartupPort(service);
      assert.equal(
        reported,
        port,
        `the startup line named ${reported}, not the reserved port ${port}\n${service.output()}`,
      );

      const response = await getHealth(port);
      assert.equal(response.status, 200, `GET /health on port ${port} returned ${response.status}`);
      assert.deepEqual(
        response.body,
        HEALTH_BODY,
        `GET /health body on port ${port}: ${JSON.stringify(response.body)}`,
      );
    } finally {
      if (service !== null) await stopService(service.child);
    }
  });
