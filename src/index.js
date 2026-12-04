const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const app = require('./server');

const port = process.env.PORT || 3000;

// The port read is what is logged, not the address the listener ends up bound to: a caller that
// hands over a concrete port has to be able to read it back from the startup line.
const onListening = () => console.log(`warehouse API listening on ${port}`);

const certFile = process.env.TLS_CERT_FILE;
const keyFile = process.env.TLS_KEY_FILE;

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
  https
    .createServer(
      { cert: fs.readFileSync(certFile), key: fs.readFileSync(keyFile), passphrase },
      app,
    )
    .listen(port, onListening);
} else {
  http.createServer(app).listen(port, onListening);
}
