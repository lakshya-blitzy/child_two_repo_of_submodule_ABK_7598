const crypto = require('node:crypto');
const express = require('express');
const app = express();
app.use(express.json());

const inventory = new Map();
const shipments = new Map();

// Parsed per request rather than once at import: the caller registry is the process
// environment's WAREHOUSE_API_KEYS, and an absent or empty value yields no entries, so the
// shipment routes refuse every request instead of falling open.
function inspectApiKeys(raw) {
  const registry = new Map();
  const problems = [];
  const warnings = [];
  if (typeof raw !== 'string' || raw.trim() === '') return { registry, problems, warnings };
  const tokenOwners = new Map();
  let position = 0;
  for (const entry of raw.split(',')) {
    position += 1;
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const separator = trimmed.indexOf(':');
    if (separator === -1) {
      problems.push(`entry ${position} has no ':' separator; expected callerId:token`);
      continue;
    }
    const callerId = trimmed.slice(0, separator).trim();
    const token = trimmed.slice(separator + 1).trim();
    if (!callerId) {
      problems.push(`entry ${position} has an empty caller id`);
      continue;
    }
    if (!token) {
      problems.push(`entry ${position} (caller '${callerId}') has an empty token`);
      continue;
    }
    if (registry.has(callerId)) {
      problems.push(`caller '${callerId}' is registered more than once (entry ${position})`);
      continue;
    }
    if (tokenOwners.has(token)) {
      problems.push(`entries for callers '${tokenOwners.get(token)}' and '${callerId}' share one token`);
      continue;
    }
    // The Bearer pattern's token class is [^\s,]+, so a token carrying whitespace or a byte
    // outside printable ASCII can never be presented by any client and must not be stored.
    if (/\s/.test(token)) {
      problems.push(`the token for caller '${callerId}' contains whitespace, which an Authorization header cannot present`);
      continue;
    }
    if (!/^[\x21-\x7e]+$/.test(token)) {
      problems.push(`the token for caller '${callerId}' contains characters outside printable ASCII, which an Authorization header cannot present`);
      continue;
    }
    // A caller id may not contain ':', so a ':' in the token means an entry was written with one
    // and read back as its prefix; it is reported but the entry is still usable as written.
    if (token.includes(':')) {
      warnings.push(`the token for caller '${callerId}' contains ':'; a callerId may not contain ':', so a caller id with a ':' is read as part of the token`);
    }
    registry.set(callerId, token);
    tokenOwners.set(token, callerId);
  }
  // A value that holds something but yields no usable entry is as unusable as one with a bad
  // entry, and is reported the same way instead of passing for an intentionally empty registry.
  if (problems.length === 0 && registry.size === 0) {
    problems.push('no usable callerId:token entry was found');
  }
  // An entry the service cannot use makes the registry unusable rather than silently weaker, so
  // a mis-typed value refuses every credential instead of authenticating a truncated or
  // ambiguous one.
  if (problems.length > 0) return { registry: new Map(), problems, warnings };
  return { registry, problems, warnings };
}

function parseApiKeys(raw) {
  return inspectApiKeys(raw).registry;
}

// Read once at load only to report it: a registry the service cannot use is logged when it is
// read instead of being discovered through request-time 401s. This never throws and never exits,
// because an unusable registry must still start and refuse every shipment operation.
const startupRegistry = inspectApiKeys(process.env.WAREHOUSE_API_KEYS);
for (const problem of startupRegistry.problems) {
  console.warn(`warehouse API keys: ${problem}; no credential is accepted until this is corrected`);
}
for (const warning of startupRegistry.warnings) {
  console.warn(`warehouse API keys: ${warning}`);
}

// Anchored, and excluding whitespace and commas from the token, so a joined value such as
// "Bearer a, Bearer b" is refused rather than partially parsed.
const BEARER_PATTERN = /^Bearer +([^\s,]+)$/i;

function authenticate(req, res, next) {
  const header = req.headers.authorization;
  const match = typeof header === 'string' ? BEARER_PATTERN.exec(header.trim()) : null;
  // A 401 must carry a challenge (RFC 9110 §15.5.2), so each refusal names the Bearer scheme.
  if (!match) return res.status(401).set('WWW-Authenticate', 'Bearer').json({ error: 'unauthorized' });
  const presented = Buffer.from(match[1], 'utf8');
  for (const [callerId, token] of parseApiKeys(process.env.WAREHOUSE_API_KEYS)) {
    const expected = Buffer.from(token, 'utf8');
    // timingSafeEqual throws on unequal lengths instead of returning false, so the length is
    // compared first: a throw here would answer 500 and disclose the expected token length.
    if (expected.length !== presented.length) continue;
    if (crypto.timingSafeEqual(expected, presented)) {
      req.caller = callerId;
      return next();
    }
  }
  return res.status(401).set('WWW-Authenticate', 'Bearer').json({ error: 'unauthorized' });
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
  const { sku, name, quantity, reorderLevel = 5 } = req.body;
  if (!sku || !name || !Number.isInteger(quantity) || quantity < 0) {
    return res.status(400).json({ error: 'invalid inventory payload' });
  }
  if (inventory.has(sku)) return res.status(409).json({ error: 'duplicate sku' });
  const item = { sku, name, quantity, reorderLevel };
  inventory.set(sku, item);
  return res.status(201).json(item);
});

app.get('/inventory', (_req, res) => res.json([...inventory.values()]));

app.post('/shipments', authenticate, (req, res) => {
  const { sku, quantity, destination } = req.body;
  const item = inventory.get(sku);
  if (!item) return res.status(404).json({ error: 'sku not found' });
  if (!Number.isInteger(quantity) || quantity <= 0) {
    return res.status(400).json({ error: 'quantity must be positive' });
  }
  if (item.quantity < quantity) return res.status(409).json({ error: 'insufficient inventory' });
  const id = `SHP-${crypto.randomUUID()}`;
  item.quantity -= quantity;
  const shipment = { id, sku, quantity, destination, status: 'created', owner: req.caller };
  shipments.set(id, shipment);
  return res.status(201).json(publicShipment(shipment));
});

app.get('/shipments/:id', authenticate, (req, res) => {
  const shipment = shipments.get(req.params.id);
  // One branch for both refusals: a record that is not the caller's answers exactly what an
  // unknown identifier answers, so the route cannot be used to test whether one exists.
  if (!shipment || shipment.owner !== req.caller) {
    return res.status(404).json({ error: 'shipment not found' });
  }
  return res.json(publicShipment(shipment));
});

app.post('/shipments/:id/dispatch', authenticate, (req, res) => {
  const shipment = shipments.get(req.params.id);
  // Ownership is decided before the state guard below, so a non-owner cannot learn a
  // record's state from a 409.
  if (!shipment || shipment.owner !== req.caller) {
    return res.status(404).json({ error: 'shipment not found' });
  }
  if (shipment.status !== 'created') return res.status(409).json({ error: 'shipment cannot be dispatched' });
  shipment.status = 'dispatched';
  shipment.carrier = req.body.carrier || 'standard';
  return res.json(publicShipment(shipment));
});

// Express's default handler answers a body the parser rejected with an HTML page carrying the
// error's stack, so this terminal middleware maps every failure onto the JSON envelope the rest
// of the service speaks, keeping absolute paths and framework types off the wire.
app.use((err, _req, res, next) => {
  // Nothing arrived as an error, or the response is already under way: delegate rather than
  // dereference, so the handler cannot fail inside itself.
  if (!err || res.headersSent) return next(err);
  if (err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'invalid request body' });
  }
  if (err.type === 'entity.too.large') {
    return res.status(413).json({ error: 'request body too large' });
  }
  // A client fault the parser classified itself, such as an unsupported charset or content
  // encoding, keeps its own status under the same envelope; everything else is a server fault
  // whose detail stays in the process.
  if (Number.isInteger(err.status) && err.status >= 400 && err.status <= 499) {
    return res.status(err.status).json({ error: 'invalid request body' });
  }
  return res.status(500).json({ error: 'internal server error' });
});

module.exports = app;
