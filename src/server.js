const crypto = require('node:crypto');
const express = require('express');
const {
  securityHeaders,
  corsPolicy,
  globalLimiter,
  authLimiter,
  trustProxyHops,
} = require('./security');
const { validateInventory, validateShipment, validateDispatch } = require('./validate');

const app = express();

// The hop count is applied before anything reads the client address. With no proxy declared the
// counter keys on the socket peer, so a caller cannot mint a fresh counter per request by
// inventing an X-Forwarded-For entry; an operator behind a proxy they control declares the hops.
app.set('trust proxy', trustProxyHops);
// The order below is what makes the controls hold rather than merely exist: the header set is
// outermost, so a 429 from the limiter, a 400 from the parser and every route refusal still carry
// it; the origin policy sits ahead of the limiter so a browser preflight is answered without being
// charged to the caller's budget or stripped of its allow headers; and the limiter sits ahead of
// body parsing, so a flood is refused at the cheapest point in the chain.
app.use(securityHeaders());
app.use(corsPolicy());
app.use(globalLimiter);
// The bound is declared rather than inherited from the parser's default, so the size this service
// accepts is a setting of its own.
app.use(express.json({ limit: '100kb' }));

const inventory = new Map();
const shipments = new Map();

// The registry the routes authenticate against is parsed per request from the process
// environment's WAREHOUSE_API_KEYS, and an absent or empty value yields no entries, so the
// shipment routes refuse every request instead of falling open.
function parseApiKeys(raw) {
  const registry = new Map();
  if (typeof raw !== 'string') return registry;
  for (const entry of raw.split(',')) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    // A caller id may not contain ':', so everything after the first colon is the token, and a
    // token that itself contains one is used exactly as written.
    const separator = trimmed.indexOf(':');
    if (separator === -1) continue;
    const callerId = trimmed.slice(0, separator).trim();
    const token = trimmed.slice(separator + 1).trim();
    if (!callerId || !token) continue;
    registry.set(callerId, token);
  }
  return registry;
}

// Anchored, and excluding whitespace and commas from the token, so a joined value such as
// "Bearer a, Bearer b" is refused rather than partially parsed.
const BEARER_PATTERN = /^Bearer +([^\s,]+)$/i;

function authenticate(req, res, next) {
  // Node keeps only the first of repeated Authorization fields and discards the rest, so a second
  // credential would be silently ignored: the raw header list is counted instead, and anything
  // other than exactly one credential field is refused before it can decide who is calling.
  let credentialFields = 0;
  for (let index = 0; index < req.rawHeaders.length; index += 2) {
    if (String(req.rawHeaders[index]).toLowerCase() === 'authorization') credentialFields += 1;
  }
  if (credentialFields !== 1) return res.status(401).json({ error: 'unauthorized' });
  const header = req.headers.authorization;
  const match = typeof header === 'string' ? BEARER_PATTERN.exec(header.trim()) : null;
  if (!match) return res.status(401).json({ error: 'unauthorized' });
  const presented = Buffer.from(match[1], 'utf8');
  let caller = null;
  // Every entry is compared and a match is only remembered, so a refusal costs the same work
  // whether or not one entry matched. timingSafeEqual throws on unequal lengths instead of
  // returning false, so the byte length is compared first: a throw here would answer 500 and
  // disclose the expected token length. That per-entry length compare is the residual signal and
  // it discloses only how many registry tokens share the presented value's length, never a token.
  for (const [callerId, token] of parseApiKeys(process.env.WAREHOUSE_API_KEYS)) {
    const expected = Buffer.from(token, 'utf8');
    if (expected.length !== presented.length) continue;
    if (crypto.timingSafeEqual(expected, presented)) caller = callerId;
  }
  if (caller === null) return res.status(401).json({ error: 'unauthorized' });
  req.caller = caller;
  return next();
}

// The sole construction site for a shipment body. The stored record keeps `owner`, which is
// the entitlement key and is never emitted.
function publicShipment(shipment) {
  const view = {
    id: shipment.id,
    sku: shipment.sku,
    quantity: shipment.quantity,
    destination: shipment.destination,
    status: shipment.status,
  };
  if (shipment.carrier !== undefined) view.carrier = shipment.carrier;
  return view;
}

app.get('/health', (_req, res) => res.json({ status: 'ok' }));

app.post('/inventory', (req, res) => {
  // The validator is called from the handler, as the other two body routes call theirs, and it stays
  // the first thing this handler does: the guard it replaced sat at the top of the handler body, so
  // its 400 still precedes the duplicate-SKU 409 exactly as it always has.
  let payloadValid = false;
  validateInventory(req, res, () => {
    payloadValid = true;
  });
  if (!payloadValid || res.headersSent) return undefined;
  const { sku, name, quantity, reorderLevel = 5 } = req.body;
  if (inventory.has(sku)) return res.status(409).json({ error: 'duplicate sku' });
  const item = { sku, name, quantity, reorderLevel };
  inventory.set(sku, item);
  return res.status(201).json(item);
});

app.get('/inventory', (_req, res) => res.json([...inventory.values()]));

// Each shipment route runs the whole caller registry through a timing-safe comparison per request,
// so the tighter credential-route limiter is mounted ahead of `authenticate` to spend its bound
// before that work is done.
app.post('/shipments', authLimiter, authenticate, (req, res) => {
  const { sku, quantity, destination } = req.body;
  const item = inventory.get(sku);
  if (!item) return res.status(404).json({ error: 'sku not found' });
  if (!Number.isInteger(quantity) || quantity <= 0) {
    return res.status(400).json({ error: 'quantity must be positive' });
  }
  // The payload validator runs here rather than as a route middleware because both refusals above
  // have to answer first: a malformed request that also names an unknown SKU still answers 404, and
  // the quantity 400 keeps its exact body. Everything below this line mutates state, so no payload
  // reaches a mutation unvalidated.
  let payloadValid = false;
  validateShipment(req, res, () => {
    payloadValid = true;
  });
  if (!payloadValid || res.headersSent) return undefined;
  if (item.quantity < quantity) return res.status(409).json({ error: 'insufficient inventory' });
  item.quantity -= quantity;
  const id = `SHP-${crypto.randomUUID()}`;
  const shipment = { id, sku, quantity, destination, status: 'created', owner: req.caller };
  shipments.set(id, shipment);
  return res.status(201).json(publicShipment(shipment));
});

app.get('/shipments/:id', authLimiter, authenticate, (req, res) => {
  const shipment = shipments.get(req.params.id);
  // One branch for both refusals: a record that is not the caller's answers exactly what an
  // unknown identifier answers, so the route cannot be used to test whether one exists.
  if (!shipment || shipment.owner !== req.caller) {
    return res.status(404).json({ error: 'shipment not found' });
  }
  return res.json(publicShipment(shipment));
});

app.post('/shipments/:id/dispatch', authLimiter, authenticate, (req, res) => {
  const shipment = shipments.get(req.params.id);
  // Ownership is decided before the state guard below, so a non-owner cannot learn a
  // record's state from a 409.
  if (!shipment || shipment.owner !== req.caller) {
    return res.status(404).json({ error: 'shipment not found' });
  }
  if (shipment.status !== 'created') return res.status(409).json({ error: 'shipment cannot be dispatched' });
  // The payload validator runs here rather than as a route middleware for the same reason as the
  // shipment route's: both refusals above have to answer first, so a supplied-but-invalid carrier on
  // an unknown, another caller's or already-dispatched shipment keeps its 404 or 409, and only a
  // dispatch that will actually be applied is refused 400. The mutation below is the sole effect, so
  // no payload reaches it unvalidated.
  let payloadValid = false;
  validateDispatch(req, res, () => {
    payloadValid = true;
  });
  if (!payloadValid || res.headersSent) return undefined;
  shipment.status = 'dispatched';
  shipment.carrier = req.body.carrier || 'standard';
  return res.json(publicShipment(shipment));
});

module.exports = app;
