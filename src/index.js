const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');

// Express resolves its error environment once, when the app is created, and hands that value to the
// final handler that writes the HTML page for a request the JSON parser refuses or for any error
// nothing else answered. Left unset it is `development`, and that page then carries err.stack —
// absolute node_modules paths, the dependency frames and the parser's own message — to whichever
// anonymous caller provoked the refusal. The default is established here, before the app is
// required, so the launch this runbook documents is the hardened one; a value an operator sets
// explicitly is left exactly as that operator set it.
process.env.NODE_ENV = process.env.NODE_ENV || 'production';

const app = require('./server');

const DEFAULT_PORT = 3000;

// A port has to reach listen() as a whole number from 0 to 65535, and anything else has to stop the
// process here rather than be passed on. Node reads a string that is not a number as the path of a
// Unix-domain socket, so a mistyped value would create a socket file inside this checkout, print a
// listening line and serve no TCP client at all — a process that looks healthy and answers nobody.
// 0 is accepted because it asks the kernel for a free port, and an absent or blank value keeps the
// documented default of 3000.
const readPort = () => {
  const value = process.env.PORT;
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (trimmed === '') return DEFAULT_PORT;
  const port = /^\d+$/.test(trimmed) ? Number(trimmed) : NaN;
  if (!Number.isInteger(port) || port > 65535) {
    console.error('PORT must be a whole number from 0 to 65535 to name the port to bind');
    process.exit(1);
  }
  return port;
};

const port = readPort();

// The address the listener actually bound is what is logged, not the value that was read: a port of
// 0 asks the kernel to choose one, so only the bound socket can say which port this process serves
// on, and an operator who reads the startup line back has to get that answer.
const onListening = (server) => () =>
  console.log(`warehouse API listening on ${server.address().port}`);

// A path that is absent, not a string, or blank once trimmed is read as unset rather than as a
// value: an environment file that templates a variable it means to leave out still exports an empty
// string, and a half-pair check that took one as present would hand it to fs.readFileSync and stop
// on an uncaught ENOENT instead of naming the variable the operator actually left out. The
// surrounding whitespace is dropped so it never becomes part of the filename either.
const readPath = (name) => {
  const value = process.env[name];
  if (typeof value !== 'string') return undefined;
  return value.trim() || undefined;
};

const certFile = readPath('TLS_CERT_FILE');
const keyFile = readPath('TLS_KEY_FILE');

// Half a TLS configuration is a misconfiguration rather than a request for cleartext: a process
// that quietly served HTTP while the operator believed it was serving TLS would assert a transport
// it does not have, so it stops and names the variable that was left out.
if (certFile && !keyFile) {
  console.error('TLS_KEY_FILE must be set together with TLS_CERT_FILE to serve TLS');
  process.exit(1);
}
if (keyFile && !certFile) {
  console.error('TLS_CERT_FILE must be set together with TLS_KEY_FILE to serve TLS');
  process.exit(1);
}

// The bind stays host-less, exactly as before, so which interfaces this process is reachable on is
// decided by the network as it always was and never by whether TLS is served.
if (certFile && keyFile) {
  // An absent passphrase stays undefined so an unencrypted key is read as one; an empty string
  // would reach the TLS layer as a passphrase to decrypt with. The certificate and key arrive as
  // file paths the operator supplies at launch, never as values held in the repository.
  const passphrase = process.env.TLS_KEY_PASSPHRASE || undefined;
  const server = https.createServer(
    { cert: fs.readFileSync(certFile), key: fs.readFileSync(keyFile), passphrase },
    app,
  );
  server.listen(port, onListening(server));
} else {
  const server = http.createServer(app);
  server.listen(port, onListening(server));
}
