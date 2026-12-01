const crypto = require('node:crypto');
const express = require('express');
const app = express();
app.use(express.json());

const inventory = new Map();
const shipments = new Map();

// Parsed per request rather than once at import: the caller registry is the process
// environment's WAREHOUSE_API_KEYS, and an absent or empty value yields no entries, so the
// shipment routes refuse every request instead of falling open.
function parseApiKeys(raw) {
  const registry = new Map();
  if (typeof raw !== 'string' || raw.length === 0) return registry;
  for (const entry of raw.split(',')) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const separator = trimmed.indexOf(':');
    if (separator <= 0) continue;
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
  const header = req.headers.authorization;
  const match = typeof header === 'string' ? BEARER_PATTERN.exec(header.trim()) : null;
  if (!match) return res.status(401).json({ error: 'unauthorized' });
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
  return res.status(401).json({ error: 'unauthorized' });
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
  item.quantity -= quantity;
  const id = `SHP-${crypto.randomUUID()}`;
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

module.exports = app;
