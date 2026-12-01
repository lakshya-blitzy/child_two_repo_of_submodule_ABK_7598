# Child Two — Warehouse Catalogue API

An Express service for inventory intake, shipment creation, shipment lookup and dispatch.

## Run
`npm install`
`npm start`

## Existing tests
`npm test`

## Authentication
Shipment operations require a bearer credential. `WAREHOUSE_API_KEYS` holds the caller registry: a comma-separated list of `callerId:token` pairs supplied by the operator at process start, for example `warehouse-a:<high-entropy-secret>,warehouse-b:<high-entropy-secret>`. Each token identifies one caller, and a shipment is reachable only by the caller that created it.

An entry the service cannot use — no `:`, an empty caller id or token, a token containing whitespace or non-ASCII characters, a repeated caller id or a repeated token — makes the whole registry unusable, so the three operations refuse every request and the reason is logged at startup. A comma separates entries, so neither half may contain one. Both halves are trimmed of the whitespace around them; a token must then be printable ASCII with no whitespace, and a caller id must be non-empty and must not contain `:`, so everything after the first colon is the token, and is otherwise used exactly as written.

Present the token as `Authorization: Bearer <token>`. No other header is read, and the value must be exactly one well-formed credential, so a header carrying two credentials is refused. The credential is required on `POST /shipments`, `GET /shipments/:id` and `POST /shipments/:id/dispatch`; `GET /health`, `GET /inventory` and `POST /inventory` stay open.

A missing, malformed or unrecognised credential is refused with `401 {"error":"unauthorized"}`. An identifier that does not exist and a shipment that belongs to another caller both answer `404 {"error":"shipment not found"}`, deliberately identical so the route does not reveal whether a record exists. A shipment response carries only `id`, `sku`, `quantity`, `destination` and `status`, plus `carrier` once dispatched.

If `WAREHOUSE_API_KEYS` is unset or empty the registry holds no entries and the three shipment operations refuse every request with `401`. That is intended fail-closed behaviour, not a fault.

New shipments receive `SHP-<uuid>` identifiers, a v4 UUID behind the existing `SHP-` prefix, in place of the previous sequential `SHP-<n>` ids, so the identifier space cannot be walked.

Start the listener with the registry in its environment, for example `WAREHOUSE_API_KEYS='warehouse-a:<high-entropy-secret>' PORT=3000 node src/index.js`. `PORT` is optional and defaults to 3000; it is the port the listener binds. The listener comes from `src/index.js`: the `start` script runs `src/server.js`, which exports the app without binding a port.

## Deliberate analysis gaps
The suite covers the health route in `test/routes.test.js`, shipment authorization in `test/security.test.js` (authentication, ownership, field exposure and identifier shape), and the whole inventory-to-dispatch journey in `test/e2e/shipment-flow.test.js` (intake, shipment creation, inventory decrement, retrieval and dispatch). It also covers the caller registry in `test/registry.test.js` (an unusable entry refusing every credential, the empty and unset registry failing closed, a token containing a colon kept as written, and the startup diagnostics), the error envelope in `test/error-envelope.test.js` (a rejected or oversized body answered as JSON, with the public routes still working afterwards), the `Bearer` challenge on each protected route and its absence on an accepted read in `test/auth-challenge.test.js`, and creation atomicity in `test/create-atomicity.test.js` (a creation that cannot mint an identifier leaves inventory untouched). Boundary and conflict behaviours (duplicate SKU, insufficient inventory, repeated dispatch) also need tests.
