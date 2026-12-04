# Child Two — Warehouse Catalogue API

An Express service for inventory intake, shipment creation, shipment lookup and dispatch.

## Run
`npm install`
`node src/index.js` (listens on port 3000)

## Existing tests
`npm test`

## Authentication
Shipment operations require a bearer credential. `WAREHOUSE_API_KEYS` holds the caller registry: a comma-separated list of `callerId:token` pairs supplied by the operator at process start, for example `warehouse-a:<high-entropy-secret>,warehouse-b:<high-entropy-secret>`. Each token identifies one caller, and a shipment is reachable only by the caller that created it.

Present the token as `Authorization: Bearer <token>`. No other header is read, and a request must carry exactly one well-formed credential, so two credentials — joined in one header or split across two `Authorization` fields — are refused. The credential is required on `POST /shipments`, `GET /shipments/:id` and `POST /shipments/:id/dispatch`; `GET /health`, `GET /inventory` and `POST /inventory` stay open.

A missing, malformed or unrecognised credential is refused with `401 {"error":"unauthorized"}`. An identifier that does not exist and a shipment that belongs to another caller both answer `404 {"error":"shipment not found"}`, deliberately identical so the route does not reveal whether a record exists. A shipment response carries only `id`, `sku`, `quantity`, `destination` and `status`, plus `carrier` once dispatched.

If `WAREHOUSE_API_KEYS` is unset, empty, or holds no `callerId:token` entry at all, the registry holds no entries and the three shipment operations refuse every request with `401`. That is intended fail-closed behaviour, not a fault.

New shipments receive `SHP-<uuid>` identifiers, a v4 UUID behind the existing `SHP-` prefix, in place of the previous sequential `SHP-<n>` ids, so the identifier space cannot be walked.

## Deliberate analysis gaps
The health route (`test/routes.test.js`), the end-to-end journey (`test/e2e/shipment-flow.test.js`) and the shipment authorization tests (`test/security.test.js`) are now covered. Boundary and conflict behaviours (duplicate SKU, insufficient inventory, repeated dispatch) also need tests.
