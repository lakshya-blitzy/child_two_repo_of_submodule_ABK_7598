const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const https = require('node:https');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

// The HTTPS control is a property of the listener, so it is only observable from outside the
// process that serves it: this file spawns src/index.js as its own process, addresses it over
// loopback TCP, and asserts what a client sees — a completed handshake, the transport assertion
// that goes with it, and a cleartext request that is not served at all. Nothing under src/ is
// required here, and no internal counter, timing or mock stands in for an observation.
//
// Certificate issuance and renewal are operator obligations the code cannot supply, so they are
// not asserted here: a throwaway self-signed pair stands in for the operator's material, and
// nothing about its dates or fingerprints is claimed.
const SERVICE_ROOT = path.join(__dirname, '..');
const ENTRY = path.join(SERVICE_ROOT, 'src', 'index.js');

// Each bound belongs to the wait it is named after: readiness as a whole, the pause between
// attempts, the grace SIGTERM gets before SIGKILL, one readiness attempt, one HTTP request, and a
// backstop above every internal worst case so it can never pre-empt a bounded failure that reports
// its own cause.
const READY_TIMEOUT_MS = 10000;
const POLL_INTERVAL_MS = 100;
const STOP_TIMEOUT_MS = 5000;
const READY_ATTEMPT_TIMEOUT_MS = 2000;
const REQUEST_TIMEOUT_MS = 5000;
const TEST_TIMEOUT_MS = 60000;

// The value src/security.js sends once the operator declares a TLS transport.
const EXPECTED_HSTS = 'max-age=31536000; includeSubDomains';
// A sample of the header set, enough to show the middleware reaches a TLS response too: the full
// set, and the absent direction of HSTS on a cleartext listener, are test/security-headers.test.js's
// subject.
const EXPECTED_HEADERS = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'SAMEORIGIN',
};
const HEALTH_BODY = { status: 'ok' };
// The cleartext request is written as raw bytes rather than through a client library, because the
// assertion is about what the listener does with plaintext, and a status line in the reply is the
// one thing a listener that serves only TLS never sends: it answers nothing or an alert record and
// closes. Bytes a library could have negotiated upward would prove less than bytes that can only
// be plaintext HTTP.
const CLEARTEXT_REQUEST = 'GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n';
const HTTP_STATUS_LINE_PREFIX = 'HTTP/1.';

// The subject the mint step requests, which is what makes the peer certificate provably the one
// this connection presented rather than the empty object a cleartext reply would leave behind.
const CERTIFICATE_COMMON_NAME = '127.0.0.1';
const OPENSSL_SKIP_REASON = 'openssl is not available on this host';

// Probed once, when this file loads, so the cases that need a certificate skip themselves cleanly
// on a host without openssl while the fail-closed case — which needs none — still runs everywhere.
const OPENSSL_PROBE = spawnSync('openssl', ['version'], { encoding: 'utf8' });
const OPENSSL_AVAILABLE = OPENSSL_PROBE.status === 0;

// Every variable that decides the child's transport or its request budgets: src/index.js chooses
// between http and https from the TLS_* pair, and src/security.js reads the limiter settings and the
// proxy hop count when it is required. The child inherits this process's environment, so a value left
// set in the shell would otherwise decide what a test observes — an ambient TLS pair moves the child
// to HTTPS, a low RATE_LIMIT_MAX answers a case with 429s instead of what it asserts, and an inherited
// hop count changes the key the limiter counts against. They are stripped here and then either stated
// by spawnService or left at the default src/security.js documents.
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

// A throwaway certificate in the system temp directory: never inside the repository, because key
// material must not be able to reach version control even by accident.
function mintCertificate() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'warehouse-tls-'));
  const certPath = path.join(directory, 'cert.pem');
  const keyPath = path.join(directory, 'key.pem');
  const minted = spawnSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      keyPath,
      '-out',
      certPath,
      '-days',
      '1',
      '-subj',
      `/CN=${CERTIFICATE_COMMON_NAME}`,
    ],
    { encoding: 'utf8' },
  );
  assert.equal(
    minted.status,
    0,
    `openssl could not mint a throwaway certificate: ${minted.error ? minted.error.message : minted.stderr}`,
  );
  return { directory, certPath, keyPath };
}

function removeCertificate(material) {
  fs.rmSync(material.directory, { recursive: true, force: true });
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
  // The limiter bounds are stated rather than inherited, at the values src/security.js documents as
  // its defaults: a global 1000 per minute and 300 per minute on the credential routes, both far above
  // the handful of requests this file makes, so no case can be throttled by its own run. The case's
  // own TLS_* values are spread first, so they still reach the child.
  const child = spawn(process.execPath, [ENTRY], {
    cwd: SERVICE_ROOT,
    env: childEnv({
      ...env,
      PORT: String(port),
      RATE_LIMIT_WINDOW_MS: '60000',
      RATE_LIMIT_MAX: '1000',
      RATE_LIMIT_AUTH_WINDOW_MS: '60000',
      RATE_LIMIT_AUTH_MAX: '300',
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  // Both pipes are drained into one buffer: an unread pipe blocks the child once full, and the
  // buffer is what turns a failed start into a diagnosable error instead of a bare timeout.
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

// A TLS request that outlives its bound fails the attempt rather than hanging the run. The
// certificate is self-signed, and the exception to the default verification is scoped to this one
// request object: process.env.NODE_TLS_REJECT_UNAUTHORIZED and https.globalAgent are left untouched,
// because an inherited global would weaken every other request this process makes.
function httpsGet(port, requestPath, signal) {
  return new Promise((resolve, reject) => {
    const request = https.request(
      {
        host: '127.0.0.1',
        port,
        path: requestPath,
        method: 'GET',
        rejectUnauthorized: false,
        // A dedicated connection per request: the handshake the assertions inspect is then this
        // request's own, and no socket is pooled past the child process that served it.
        agent: false,
        timeout: REQUEST_TIMEOUT_MS,
        ...(signal === undefined ? {} : { signal }),
      },
      (response) => {
        // The socket is read here rather than after the body, so the connection the response came
        // over is what the assertions inspect.
        const socket = response.socket;
        let body = '';
        response.setEncoding('utf8');
        response.on('data', (chunk) => {
          body += chunk;
        });
        response.on('end', () => {
          resolve({
            status: response.statusCode,
            headers: response.headers,
            body,
            encrypted: socket !== null && socket.encrypted === true,
            peerCertificate: socket === null ? null : socket.getPeerCertificate(),
          });
        });
        response.on('error', reject);
      },
    );
    request.on('error', reject);
    // Destroying with an error routes the timeout through 'error', so every failure path of this
    // helper settles the promise the same way and leaves no socket open.
    request.on('timeout', () => {
      request.destroy(new Error(`no response within ${REQUEST_TIMEOUT_MS} ms`));
    });
    request.end();
  });
}

// A cleartext request over a plain TCP socket, which is the only way to inspect what the listener
// did with it: fetch's rejection says the request failed, not that a listener ever saw it. Resolves
// once the connection ends, with whether the TCP connect completed, the bytes received and how the
// connection ended; a connection that neither closes nor fails within the bound is destroyed and
// reported, so nothing outlives the case and a silent listener cannot pass as a refusal.
function sendCleartext(port) {
  return new Promise((resolve, reject) => {
    let connected = false;
    let data = '';
    let endedBy = null;
    let settled = false;
    const socket = net.createConnection({ host: '127.0.0.1', port });
    socket.setEncoding('utf8');
    const bound = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(
        new Error(
          `a cleartext request to port ${port} was neither answered nor closed within ` +
            `${REQUEST_TIMEOUT_MS} ms`,
        ),
      );
    }, REQUEST_TIMEOUT_MS);
    const settle = () => {
      if (settled) return;
      settled = true;
      clearTimeout(bound);
      socket.destroy();
      resolve({ connected, data, endedBy });
    };
    socket.on('connect', () => {
      connected = true;
      socket.write(CLEARTEXT_REQUEST);
    });
    socket.on('data', (chunk) => {
      data += chunk;
    });
    // Both endings are collected rather than raised: an orderly close and a reset are equally a
    // refusal, and the caller needs the bytes more than the reason the socket ended.
    socket.on('close', () => {
      endedBy = endedBy === null ? 'close' : endedBy;
      settle();
    });
    socket.on('error', (error) => {
      endedBy = error.code === undefined ? error.message : error.code;
      settle();
    });
  });
}

// Readiness over TLS, not over fetch: the listener only answers a handshake, so a cleartext probe
// would report a server that is serving correctly as unreachable.
async function waitForHttpsReady(service) {
  const { child, port } = service;
  // The deadline error carries the last reason seen, so a listener answering 500 is distinguishable
  // from a start that was merely slow.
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
      const response = await httpsGet(
        port,
        '/health',
        // The attempt takes what is left of the readiness budget, so a socket that completes a
        // handshake but never answers cannot push the wait past the deadline.
        AbortSignal.any([
          service.stopWaiting.signal,
          AbortSignal.timeout(
            Math.min(READY_ATTEMPT_TIMEOUT_MS, Math.max(deadline - Date.now(), 1)),
          ),
        ]),
      );
      if (response.status === 200) return service;
      lastFailure = `GET /health over TLS responded ${response.status}: ${response.body}`;
    } catch (error) {
      // A refused or abandoned attempt while the listener is still binding: poll again.
      lastFailure = `GET /health over TLS failed: ${error.message}`;
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }

  child.kill('SIGKILL');
  throw new Error(
    `service did not become ready over TLS on port ${port} within ${READY_TIMEOUT_MS} ms\n` +
      `last attempt: ${lastFailure}\n${service.output()}`,
  );
}

async function startService(env) {
  const service = await spawnService(env);
  try {
    return await waitForHttpsReady(service);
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

// The fail-closed cases assert an exit rather than a response, so they wait on the process itself.
// A child still running when the bound elapses is the defect those cases exist to catch — a
// misconfiguration that was ignored and left the service serving cleartext — so it is killed and
// reported with everything it printed.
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
          `service was still running after ${timeoutMs} ms instead of stopping on a half-configured ` +
            `TLS pair\n${service.output()}`,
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

test('serves HTTPS with HSTS when TLS material is configured',
  { timeout: TEST_TIMEOUT_MS, skip: OPENSSL_AVAILABLE ? false : OPENSSL_SKIP_REASON },
  async () => {
    const material = mintCertificate();
    let service = null;
    try {
      service = await startService({
        TLS_CERT_FILE: material.certPath,
        TLS_KEY_FILE: material.keyPath,
        // The single switch that gates Strict-Transport-Security: serving TLS in-process is what an
        // operator declares with it, and without it the header assertion below would be asserting
        // against a value the configuration had deliberately switched off.
        TLS_ENABLED: '1',
      });

      const response = await httpsGet(service.port, '/health');

      assert.equal(response.status, 200, `GET /health over TLS returned ${response.status}`);
      assert.deepEqual(
        JSON.parse(response.body),
        HEALTH_BODY,
        `GET /health body: ${response.body}`,
      );
      // The transport assertion, in the present direction: this listener is reachable over TLS, so
      // every response it sends says so for a year and for its subdomains.
      assert.equal(
        response.headers['strict-transport-security'],
        EXPECTED_HSTS,
        'Strict-Transport-Security is absent or different on a TLS response',
      );
      // A cleartext reply leaves both of these empty, so it is the handshake that proves the body
      // above arrived over an encrypted connection rather than from a listener on the same port.
      assert.equal(
        response.encrypted,
        true,
        'the connection carrying the response is not encrypted',
      );
      assert.equal(
        typeof response.peerCertificate,
        'object',
        `the peer certificate is a ${typeof response.peerCertificate}, not a certificate object`,
      );
      assert.notEqual(
        response.peerCertificate,
        null,
        'the connection presented no peer certificate',
      );
      assert.equal(
        response.peerCertificate.subject?.CN,
        CERTIFICATE_COMMON_NAME,
        `the peer certificate subject is ${JSON.stringify(response.peerCertificate.subject)}`,
      );
      // The header set is configured as middleware, which runs after the transport is established:
      // a TLS response must carry it exactly as a cleartext one does.
      for (const [name, value] of Object.entries(EXPECTED_HEADERS)) {
        assert.equal(
          response.headers[name],
          value,
          `GET /health over TLS: ${name} is ${response.headers[name]}`,
        );
      }
    } finally {
      if (service !== null) await stopService(service.child);
      removeCertificate(material);
    }
  });

test('does not serve plaintext requests on the TLS port',
  { timeout: TEST_TIMEOUT_MS, skip: OPENSSL_AVAILABLE ? false : OPENSSL_SKIP_REASON },
  async () => {
    const material = mintCertificate();
    let service = null;
    try {
      service = await startService({
        TLS_CERT_FILE: material.certPath,
        TLS_KEY_FILE: material.keyPath,
        TLS_ENABLED: '1',
      });

      // There is no redirect and no fallback listener on this port: the handshake fails, so the
      // client sees a protocol error or a reset connection. A redirect would itself have to be
      // served in cleartext and would confirm the endpoint, and a resolved response of any status —
      // a 3xx included — would mean the TLS port also answers cleartext.
      //
      // The raw bytes are the primary observation, because a rejection alone cannot tell a failed
      // handshake from a request that never reached a listener at all: a port nothing answers on
      // rejects the same way. What separates the two is the bytes — a listener that served
      // cleartext answers with a status line, while a listener that serves only TLS answers nothing
      // or an alert record and hangs up.
      const cleartext = await sendCleartext(service.port);
      // A connection that never completed says nothing about how the listener treats cleartext, so
      // the refusal has to be one the listening socket itself produced.
      assert.equal(
        cleartext.connected,
        true,
        `the cleartext request never connected to port ${service.port}: it ended with ` +
          `${cleartext.endedBy}`,
      );
      assert.equal(
        cleartext.data.includes(HTTP_STATUS_LINE_PREFIX),
        false,
        `the TLS port answered a cleartext request with ${JSON.stringify(cleartext.data)}`,
      );
      // The same refusal as a client sees it, constrained to a refusal: the request carries its own
      // bound, whose expiry rejects with a TimeoutError, and an abort rejects with an AbortError —
      // neither observes the listener, so neither may satisfy this case.
      await assert.rejects(
        () =>
          fetch(`http://127.0.0.1:${service.port}/health`, {
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          }),
        (error) => {
          assert.notEqual(
            error.name,
            'TimeoutError',
            `the plaintext request reached its own ${REQUEST_TIMEOUT_MS} ms bound instead of being ` +
              'refused',
          );
          assert.notEqual(
            error.name,
            'AbortError',
            'the plaintext request was aborted instead of being refused',
          );
          return true;
        },
        'the TLS port served a plaintext HTTP request: cleartext was answered where only TLS may be',
      );
    } finally {
      if (service !== null) await stopService(service.child);
      removeCertificate(material);
    }
  });

// A silently ignored misconfiguration is exactly what fail-closed forbids: the process must stop
// rather than fall back to cleartext, and its message must name the variable that was left out so
// an operator can fix it without reading the source.
async function assertHalfConfigurationStops(env, missingVariable) {
  const service = await spawnService(env);
  try {
    await waitForExit(service, READY_TIMEOUT_MS);

    const { child } = service;
    // It exited on its own: a signal would mean the bound killed it, which proves nothing about
    // whether the half configuration was noticed.
    assert.equal(
      child.signalCode,
      null,
      `service was ended by signal ${child.signalCode} instead of stopping on its own`,
    );
    assert.notEqual(
      child.exitCode,
      0,
      `service exited 0 on a half-configured TLS pair\n${service.output()}`,
    );
    assert.match(
      service.output(),
      new RegExp(missingVariable),
      `the exit message does not name ${missingVariable}\n${service.output()}`,
    );
  } finally {
    await stopService(service.child);
  }
}

// No certificate is needed here: the paths only have to exist as settings, because each run stops
// before it reads them. It therefore runs on every host rather than being skipped with the cases
// that mint material.
test('exits non-zero when only half of the TLS pair is configured',
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    const certPath = path.join(os.tmpdir(), 'warehouse-audit-cert.pem');
    const keyPath = path.join(os.tmpdir(), 'warehouse-audit-key.pem');

    await assertHalfConfigurationStops({ TLS_CERT_FILE: certPath }, 'TLS_KEY_FILE');
    await assertHalfConfigurationStops({ TLS_KEY_FILE: keyPath }, 'TLS_CERT_FILE');
    // The same misconfiguration expressed with a blank value instead of a missing one: an
    // environment file that templates a variable it means to leave out exports an empty or
    // whitespace-only string, and a path set to one is a configuration error rather than an absent
    // setting — the operator set the variable, so the intent was TLS. The process therefore stops
    // naming that variable, exactly as the orders launcher reads the same value, instead of
    // treating it as unset and leaving a cleartext listener behind.
    await assertHalfConfigurationStops({ TLS_CERT_FILE: ' ', TLS_KEY_FILE: keyPath }, 'TLS_CERT_FILE');
    await assertHalfConfigurationStops({ TLS_CERT_FILE: certPath, TLS_KEY_FILE: '  ' }, 'TLS_KEY_FILE');
  });

// A blank value is not a half pair — the other path may be absent as well — so it stands as its own
// case. Every run here stops naming the variable that carries the blank value: nothing supplies a
// usable certificate path, so a process that read the blank as unset would start a cleartext
// listener instead of stopping, which is exactly what this case exists to catch.
test('exits non-zero when a TLS path is set but blank',
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    await assertHalfConfigurationStops({ TLS_CERT_FILE: ' ' }, 'TLS_CERT_FILE');
    await assertHalfConfigurationStops({ TLS_KEY_FILE: '  ' }, 'TLS_KEY_FILE');
    // Both blank: the certificate path is read first, so it is the variable the message names.
    await assertHalfConfigurationStops({ TLS_CERT_FILE: '', TLS_KEY_FILE: '' }, 'TLS_CERT_FILE');
  });
