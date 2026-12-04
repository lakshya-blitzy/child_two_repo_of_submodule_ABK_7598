// Boundary validators for the three request bodies this service accepts. Each export is an
// Express middleware that answers the service's existing `{"error": ...}` envelope with a 400 and
// otherwise hands the request on untouched: nothing here rewrites `req.body`, so the handler's
// `reorderLevel = 5` default and its `req.body.carrier || 'standard'` stay the only places those
// defaults are applied. Only the named fields of each payload are inspected, so a body carrying
// extra properties is accepted as it is today rather than refused for keys the handlers ignore.

const MAX_AMOUNT = 1_000_000_000;
const SKU_MIN_LENGTH = 1;
const SKU_MAX_LENGTH = 64;
const NAME_MIN_LENGTH = 1;
const NAME_MAX_LENGTH = 200;
const DESTINATION_MIN_LENGTH = 1;
const DESTINATION_MAX_LENGTH = 200;
const CARRIER_MIN_LENGTH = 1;
const CARRIER_MAX_LENGTH = 64;

const INVENTORY_ERROR = 'invalid inventory payload';
const SHIPMENT_ERROR = 'invalid shipment payload';
const DISPATCH_ERROR = 'invalid dispatch payload';

// express.json() produces a plain object for a JSON object body, and an array, string, number or
// boolean for the other shapes. Only a plain object can be read for the named fields, so every
// other shape — and a body left undefined by a parser that never ran — is refused with the
// route's own envelope instead of reaching a property read that would throw and answer 500.
function isJsonObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// C0 code points (below 0x20, which covers NUL, TAB, CR and LF) and C1 code points (0x7f-0x9f) are
// tested one character at a time rather than through a character class, so nothing rests on how a
// regular expression would treat astral pairs or the various line terminators.
function containsControlCharacter(characters) {
  return characters.some((character) => {
    const codePoint = character.codePointAt(0);
    return codePoint < 0x20 || (codePoint >= 0x7f && codePoint <= 0x9f);
  });
}

// Length is counted in characters (code points) so a character outside the basic plane counts
// once rather than as the two UTF-16 units `String.prototype.length` would report for it. A code
// point costs at most two of those units, so the cheap unit count settles the bound first and only a
// string that can still pass is spread: a body field up to the parser's 100kb bound is refused
// without an array of one element per character ever being built.
function isTextField(value, minLength, maxLength) {
  if (typeof value !== 'string') return false;
  if (value.length < minLength) return false;
  if (value.length > maxLength * 2) return false;
  const characters = [...value];
  if (characters.length < minLength || characters.length > maxLength) return false;
  return !containsControlCharacter(characters);
}

// A JSON number is the only thing that passes: Number.isInteger already refuses NaN, Infinity,
// numeric strings and booleans, so nothing here parses or coerces a submitted value.
function isBoundedInteger(value, min, max) {
  return Number.isInteger(value) && value >= min && value <= max;
}

// The refusal both existing error paths of this service already produce, so a body rejected at the
// boundary is shaped exactly like a body rejected inside a handler.
function reject(res, message) {
  return res.status(400).json({ error: message });
}

function validateInventory(req, res, next) {
  const body = req.body;
  if (!isJsonObject(body)) return reject(res, INVENTORY_ERROR);
  if (!isTextField(body.sku, SKU_MIN_LENGTH, SKU_MAX_LENGTH)) return reject(res, INVENTORY_ERROR);
  if (!isTextField(body.name, NAME_MIN_LENGTH, NAME_MAX_LENGTH)) return reject(res, INVENTORY_ERROR);
  if (!isBoundedInteger(body.quantity, 0, MAX_AMOUNT)) return reject(res, INVENTORY_ERROR);
  // reorderLevel stays optional: its absence is what leaves the handler's own default in charge,
  // while a value supplied in its place has to be a bounded integer — 0 included — rather than the
  // null, string or float the handler would otherwise store and echo back.
  if (
    Object.hasOwn(body, 'reorderLevel') &&
    !isBoundedInteger(body.reorderLevel, 0, MAX_AMOUNT)
  ) {
    return reject(res, INVENTORY_ERROR);
  }
  return next();
}

function validateShipment(req, res, next) {
  const body = req.body;
  if (!isJsonObject(body)) return reject(res, SHIPMENT_ERROR);
  if (!isTextField(body.sku, SKU_MIN_LENGTH, SKU_MAX_LENGTH)) return reject(res, SHIPMENT_ERROR);
  // destination is stored on the shipment and echoed to every caller that can read it, so it is
  // checked here rather than trusted as submitted.
  if (!isTextField(body.destination, DESTINATION_MIN_LENGTH, DESTINATION_MAX_LENGTH)) {
    return reject(res, SHIPMENT_ERROR);
  }
  // quantity is deliberately not checked here: the handler's existing guard owns that refusal and
  // its `{"error":"quantity must be positive"}` body, and a second check would either duplicate or
  // contradict it.
  return next();
}

function validateDispatch(req, res, next) {
  const body = req.body;
  if (!isJsonObject(body)) return reject(res, DISPATCH_ERROR);
  // A dispatch sent with no body arrives as `{}` and has to pass, because the handler supplies the
  // default carrier. A carrier that is supplied, though, must be a real one: the handler's
  // `carrier || 'standard'` would silently replace the default for the empty string, null or a
  // number, which would report a dispatch as accepted under a carrier nobody asked for.
  if (
    Object.hasOwn(body, 'carrier') &&
    !isTextField(body.carrier, CARRIER_MIN_LENGTH, CARRIER_MAX_LENGTH)
  ) {
    return reject(res, DISPATCH_ERROR);
  }
  return next();
}

module.exports = { validateInventory, validateShipment, validateDispatch };
