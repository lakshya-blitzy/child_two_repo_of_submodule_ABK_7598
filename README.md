# Child Two — Warehouse Catalogue API

An Express service for inventory intake, shipment creation, shipment lookup and dispatch.

## Run
`npm install`
`npm start`

Node `18.17.0` or later is required: that floor is what `package.json`'s `engines.node` declares.

`npm start` maps to `node src/server.js`, which builds the app and never binds a port, so it exits without serving anything. That is a pre-existing defect and is left as it is. Launch the entry point directly instead:

```sh
WAREHOUSE_API_KEYS='warehouse-a:<high-entropy-secret>' PORT=3000 node src/index.js
```

`PORT` defaults to `3000`. The listener binds every interface, exactly as it always has; serving TLS does not make the bind configurable.

## Existing tests
`npm test`

The security controls have their own cases: `test/security-headers.test.js` (header set and origin policy), `test/cors-default-allowlist.test.js` (the default-empty allowlist, which is read at startup and so is exercised in a file of its own), `test/rate-limit.test.js` (both bounds and the `429`), `test/validation.test.js` (payload refusals) and `test/tls.test.js` (the TLS listener; its two certificate-minting cases need `openssl` on `PATH` and are reported as skipped without it, while the cases that mint no certificate — the half-configured pair and the set-but-blank path — run on any host), plus `test/security-config.test.js` (the configuration readers — `readIntegerSetting`, `parseAllowedOrigins`, `readTlsEnabled` and `readTrustProxyHops` — exercised as pure functions of their raw values, together with the export surface of `src/security.js`; it configures no environment and binds nothing), `test/error-page.test.js` (the pages Express's final handler writes, asserted stack-free on a listener the entrypoint started), `test/rate-limit-zero.test.js` (a deliberately zero bound, and that it prints no diagnostic) and `test/port.test.js` (`PORT` validation and the port the startup line reports).

## Verification commands
Run these from this folder. The listener a check reads from is the one `## Run` launches: the port is whichever `PORT` the process was given, `3000` being the default, and a TLS listener serves that same port over `https`.

`npm test` runs the suite.

The Node advisory scan cannot run in this folder: the repository carries no lockfile, deliberately, so `npm audit --audit-level=high` stops with `ENOLOCK` instead of scanning. Run it against a scratch copy of the manifest, in a fresh directory outside the repository, and leave the lockfile it writes there:

```sh
audit_dir=$(mktemp -d) && cp package.json "$audit_dir"/ && (cd "$audit_dir" && npm install --package-lock-only --no-audit && npm audit --audit-level=high)
```

The pass condition is no vulnerabilities at high or above — zero overall on the resolved tree — and the scratch lockfile is never copied into this repository.

The header cross-check prints the response headers of a `GET`; `-k` on the `https` form accepts the certificate a local TLS run uses. Nothing binds `8443`, so both forms name the port the process was launched on — `3000` at the default:

```sh
curl -sD - -o /dev/null http://127.0.0.1:3000/health
curl -skD - -o /dev/null https://127.0.0.1:3000/health
```

Every header of `## Security headers` should appear, with `Strict-Transport-Security` only on the TLS listener.

The rate-limit cross-check needs a listener launched with a low bound, `RATE_LIMIT_MAX=2`: the requests after the bound answer `429` with `Retry-After` and the `{"error":"too many requests"}` envelope:

```sh
for i in 1 2 3; do curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3000/health; done
curl -s -D - http://127.0.0.1:3000/health
```

The TLS cross-check handshakes with a listener launched as `## HTTPS` describes — `TLS_CERT_FILE`, `TLS_KEY_FILE` and `TLS_ENABLED=1` — and fails against a plaintext one:

```sh
openssl s_client -connect 127.0.0.1:3000 -quiet
```

## Authentication
Shipment operations require a bearer credential. `WAREHOUSE_API_KEYS` holds the caller registry: a comma-separated list of `callerId:token` pairs supplied by the operator at process start, for example `warehouse-a:<high-entropy-secret>,warehouse-b:<high-entropy-secret>`. Each token identifies one caller, and a shipment is reachable only by the caller that created it.

Present the token as `Authorization: Bearer <token>`. No other header identifies the caller, and a request must carry exactly one well-formed credential, so two credentials — joined in one header or split across two `Authorization` fields — are refused. The credential is required on `POST /shipments`, `GET /shipments/:id` and `POST /shipments/:id/dispatch`; `GET /health`, `GET /inventory` and `POST /inventory` stay open.

A missing, malformed or unrecognised credential is refused with `401 {"error":"unauthorized"}`. An identifier that does not exist and a shipment that belongs to another caller both answer `404 {"error":"shipment not found"}`, deliberately identical so the route does not reveal whether a record exists. A shipment response carries only `id`, `sku`, `quantity`, `destination` and `status`, plus `carrier` once dispatched.

If `WAREHOUSE_API_KEYS` is unset, empty, or holds no `callerId:token` entry at all, the registry holds no entries and the three shipment operations refuse every request with `401`. That is intended fail-closed behaviour, not a fault.

New shipments receive `SHP-<uuid>` identifiers, a v4 UUID behind the existing `SHP-` prefix, in place of the previous sequential `SHP-<n>` ids, so the identifier space cannot be walked.

## Configuration
Every setting below except `WAREHOUSE_API_KEYS` is read once, when the process starts; the caller registry is re-parsed from the environment on every request, so a rotated token takes effect without a restart. None of the other settings is inert while it is unset: the header set is added to every response, the origin policy runs with an empty allowlist that permits no cross-origin origin, a preflight is answered `204`, `Vary: Origin` is set on every response, and both rate limits apply at their documented values. Only the transport stays cleartext until both TLS paths are supplied. A numeric setting that does not parse as a whole number within the range its control accepts falls back to its default rather than configuring a limiter nobody intended.

| Variable | Default | Effect |
|---|---|---|
| `WAREHOUSE_API_KEYS` | unset | The caller registry described in `## Authentication`. Unset means no caller is recognised. |
| `PORT` | `3000` | The port the listener binds: a whole number from `0` to `65535`, where `0` asks the kernel for a free port and the startup line reports the port actually bound. A value outside that range, or not a whole number, stops the process with a message naming `PORT` rather than starting a listener that serves nobody. |
| `CORS_ALLOWED_ORIGINS` | empty | Comma-separated, exactly matched origin allowlist. Empty permits no cross-origin origin. A `*` entry is dropped rather than passed through, so a wildcard can never become an allow-all policy. |
| `RATE_LIMIT_WINDOW_MS` | `60000` | Window of the global per-client bound. |
| `RATE_LIMIT_MAX` | `1000` | Requests one client address may make per window on any route. `0` is accepted and refuses every request, so the bound becomes a closed door rather than a control that is switched off. |
| `RATE_LIMIT_AUTH_WINDOW_MS` | `60000` | Window of the tighter shipment-route bound. |
| `RATE_LIMIT_AUTH_MAX` | `300` | Requests one client address may make per window on the three shipment routes. `0` is accepted and refuses every request on those routes. |
| `TRUST_PROXY_HOPS` | `0` | How many proxies sit in front of the service, from `0` to `10`, as described in `## Running behind a proxy`. |
| `TLS_ENABLED` | unset | The operator's declaration that this process is reachable over TLS, in-process or through a terminating proxy. It is the only switch that makes the service send `Strict-Transport-Security`. Set it to `1`, `true`, `yes` or `on`, compared after trimming and ignoring case; anything else — unset, empty, `0`, `false`, a switched-off synonym such as `off` or `no`, or a misspelling — leaves the header off. |
| `TLS_CERT_FILE` | unset | Path to the certificate chain the listener serves. A value that is set but blank — empty or whitespace only — stops the process with a message naming `TLS_CERT_FILE`, rather than being read as unset. |
| `TLS_KEY_FILE` | unset | Path to the private key matched to that certificate, read the same way: a value that is set but blank stops the process naming `TLS_KEY_FILE`. |
| `TLS_KEY_PASSPHRASE` | unset | Passphrase for an encrypted private key. |

## Security headers
Every response the service writes carries the header set `helmet` applies — a success, a `400`, a `401`, a `404`, a `409` and a `429` alike:

| Header | Value |
|---|---|
| `Content-Security-Policy` | helmet's default policy, minus `upgrade-insecure-requests` — on the responses the service writes; the responses Express's final handler writes carry `default-src 'none'` instead, as described below |
| `Strict-Transport-Security` | `max-age=31536000; includeSubDomains` — only when `TLS_ENABLED` is set |
| `X-Content-Type-Options` | `nosniff` |
| `X-Frame-Options` | `SAMEORIGIN` |
| `Referrer-Policy` | `no-referrer` |
| `Cross-Origin-Opener-Policy` | `same-origin` |
| `Cross-Origin-Resource-Policy` | `same-origin` |
| `X-Permitted-Cross-Domain-Policies` | `none` |
| `X-DNS-Prefetch-Control` | `off` |
| `X-Download-Options` | `noopen` |
| `Origin-Agent-Cluster` | `?1` |
| `X-XSS-Protection` | `0` |
| `Cache-Control` | `no-store` |

The responses Express's final handler writes rather than the service — the router's own `404`, and the parser's `400`, `413` and `415` refusals described in `## Input validation` — carry the same set except `Content-Security-Policy`, where the final handler writes `default-src 'none'`: narrower than helmet's policy, admitting no source at all. `test/security-headers.test.js` asserts exactly that value on the router's `404`.

`Cache-Control: no-store` is the one header in the set no package supplies: a response can carry a caller's shipment record, and Express's weak `ETag` would otherwise leave it conditionally reusable by a browser cache or an intermediary.

`X-Powered-By` is removed, so no response advertises the framework. The policy keeps helmet's defaults except for `upgrade-insecure-requests`, dropped for the same reason `Strict-Transport-Security` is conditional: it rewrites `http://` subresource requests to `https://` and so asserts a transport this listener may not be serving. Every other directive is left at the package's default, so the set stays current when `helmet` is upgraded.

`Strict-Transport-Security` is the one conditional header. A plaintext deployment therefore never asserts a transport it does not have, and a browser never stores an assertion the service could not honour for the max-age.

## CORS
`CORS_ALLOWED_ORIGINS` is a comma-separated allowlist matched against the `Origin` header by exact string comparison — no wildcard, no substring or suffix match and no case folding — so an entry of `https://app.example` does not admit `https://app.example.evil.test`. It is empty by default, which permits no cross-origin origin.

The policy allows the two methods the service defines (`GET`, `POST`) and the two request headers a browser caller must be allowed to send — `authorization`, the credential the shipment routes read, and `content-type`, which the JSON parser decodes — with credentials off: the service issues no cookie and keeps no session, so allowing credentials would only let a browser attach one the service never issued or validated. Preflight answers are cached for 600 seconds, and `Vary: Origin` is set on every response so an intermediate cache cannot replay one origin's grant to another.

A preflight from an origin outside the allowlist is still answered — `204`, with the allow-methods, allow-headers and max-age members — but without `Access-Control-Allow-Origin`, the member a browser acts on.

CORS is a browser read restriction, not an access control. A request from a disallowed origin is still processed and answered; what the caller loses is permission for page script to read the response. A client that is not a browser ignores the policy entirely, which is why the bearer credential of `## Authentication` remains the only admission control on the shipment routes.

## Rate limiting
Two bounds apply, both keyed on the client address:

- every route is bounded by `RATE_LIMIT_MAX` (`1000`) requests per `RATE_LIMIT_WINDOW_MS` (`60000`) window;
- `POST /shipments`, `GET /shipments/:id` and `POST /shipments/:id/dispatch` carry a tighter bound of `RATE_LIMIT_AUTH_MAX` (`300`) per `RATE_LIMIT_AUTH_WINDOW_MS` (`60000`) window, mounted ahead of the credential check, because each of them runs the whole caller registry through a timing-safe comparison per request.

`0` is an accepted value for either maximum, not a malformed one: it refuses every request on the routes that bound covers — every route for `RATE_LIMIT_MAX`, the three shipment routes for `RATE_LIMIT_AUTH_MAX` — so the bound becomes a closed door rather than a control that is switched off. No diagnostic is printed for it: a zero bound starts the service with the same output as any other and answers the `429` described below to every request.

A window above `2147483647` ms — the largest `express-rate-limit`'s in-memory store accepts — falls back to the default rather than configuring a window the store cannot sweep.

A refused request answers `429 {"error":"too many requests"}` with `Retry-After` in whole seconds, plus the draft-8 `RateLimit` and `RateLimit-Policy` members a well-behaved client can pace itself from.

Cross-origin `OPTIONS` preflights are answered by the origin middleware before the limiter runs, so a browser's preflights are not charged to its budget. The counters live in the process, so a multi-instance deployment enforces each bound per instance; a shared store is not part of this service.

## Running behind a proxy
`TRUST_PROXY_HOPS` (`0`) says how many proxies sit in front of the service. At the default the limiter keys on the socket peer, because `X-Forwarded-For` is caller-supplied: a caller free to set it would mint a fresh counter with every request. Setting the hop count is your assertion that a proxy you control appends to that header, and the limiter then reads the entry that many hops from the right.

The consequence of leaving it at `0` behind a proxy is that all callers share the proxy's address and are throttled as one client — raise the hop count when you deploy behind one. It does not affect `Strict-Transport-Security` in either direction: a proxy serving plaintext may need the hop count for correct keying alone, so only `TLS_ENABLED` asserts the transport.

What the suite covers of this is the reading of the setting rather than a request arriving through a proxy: `test/security-config.test.js` exercises the hop resolution as a pure function of the raw value, and no real proxy is bound in front of the service anywhere in the suite. The bound a proxy-fronted deployment actually enforces is therefore yours to verify.

## Input validation
Every route that accepts a body validates at the boundary, before anything is stored, and refuses with the service's single envelope:

| Route | Refusal |
|---|---|
| `POST /inventory` | `400 {"error":"invalid inventory payload"}` |
| `POST /shipments` | `400 {"error":"invalid shipment payload"}` |
| `POST /shipments/:id/dispatch` | `400 {"error":"invalid dispatch payload"}` |

`sku` is 1..64 characters, `name` and `destination` 1..200, `quantity` and `reorderLevel` integers from `0` to `1000000000`, and `carrier` 1..64 characters when it is supplied. Lengths are counted in characters, and text carrying control characters is refused. `reorderLevel` and `carrier` stay optional and keep their `5` and `standard` defaults, and properties the handlers ignore are passed over rather than refused.

A `quantity` submitted to `POST /shipments` is not checked at the boundary: the handler's own guard owns that refusal and its exact body.

Every refusal that predates these controls is unchanged — `401 {"error":"unauthorized"}`, `404 {"error":"sku not found"}`, `400 {"error":"quantity must be positive"}`, `409 {"error":"duplicate sku"}`, `409 {"error":"insufficient inventory"}`, `404 {"error":"shipment not found"}` and `409 {"error":"shipment cannot be dispatched"}`. On `POST /shipments` the order is: unknown SKU `404`, non-positive `quantity` `400`, invalid payload `400`, insufficient inventory `409` — so a malformed body that also names an unknown SKU still learns nothing about which SKUs exist. On a dispatch it is: credential `401`, unknown or another caller's shipment `404`, shipment no longer dispatchable `409`, invalid `carrier` `400`.

The identifier on `GET /shipments/:id` is deliberately not shape-checked. A shape check would answer `400` where the route's contract answers `404` for anything that is not the caller's own, turning the identical-404 property into an oracle for identifier shape.

Request bodies are parsed with a declared `100kb` bound, so a larger body is refused by the parser rather than buffered. The parser's refusals are its own, and none of them uses the service's `{"error": …}` envelope: a body over the bound answers `413`, a body whose `Content-Type` declares a charset the parser cannot decode, or whose `Content-Encoding` names an encoding it cannot decode, answers `415`, and a body that is not valid JSON answers `400`. Each is written by Express's final handler as an HTML page, carrying the header set of `## Security headers` with `Content-Security-Policy: default-src 'none'`.

`src/index.js` establishes the production error environment before it builds the app, because Express resolves its error environment once, when the app is created: those pages carry the status and its short reason alone, with no stack trace, no filesystem path and no dependency internals. A `NODE_ENV` supplied at launch is honoured rather than replaced, so `NODE_ENV=development` brings that diagnostic page back — which is why the documented launch leaves the variable unset.

## HTTPS
With both `TLS_CERT_FILE` and `TLS_KEY_FILE` set, the service serves TLS in-process through `node:https`:

```sh
TLS_CERT_FILE=/etc/warehouse/tls.crt \
TLS_KEY_FILE=/etc/warehouse/tls.key \
TLS_ENABLED=1 \
WAREHOUSE_API_KEYS='warehouse-a:<high-entropy-secret>' \
node src/index.js
```

`TLS_KEY_PASSPHRASE` supplies the passphrase for an encrypted key and is left unset for an unencrypted one. With both paths unset the service serves cleartext exactly as it did before, so local runs are unchanged.

- A plaintext request to the TLS port is not served at all: the handshake fails. There is no redirect and no fallback listener — a redirect would travel in cleartext itself and would confirm the endpoint.
- Setting only one of the two paths, or either of them to a value that is set but blank, makes the process exit non-zero and name the variable at fault, rather than silently serving cleartext to an operator who believes TLS is on. A blank path is a configuration error rather than an unset variable, which is how the orders service's launcher reads the same two names.
- `TLS_ENABLED` is separate from the file paths because TLS may instead be terminated by a proxy in front of the service. Set it in either case: it is what makes the service send `Strict-Transport-Security`.
- The bind address does not change. The listener still binds every interface, because serving TLS is a transport decision rather than a network-exposure one.
- The certificate and key **must live outside this repository**. This service's `.gitignore` excludes `*.pem`, `*.key`, `*.crt`, `*.p12` and `.env` so key material cannot be committed by accident. Issuance, renewal and custody of a real certificate, and the cipher policy and protocol floor, remain deployment obligations this service does not supply.

## Deliberate analysis gaps
The health route (`test/routes.test.js`), the end-to-end journey (`test/e2e/shipment-flow.test.js`) and the shipment authorization tests (`test/security.test.js`) are now covered, and so are the duplicate SKU `409`, the insufficient inventory `409` with the stock left untouched and the repeated dispatch — the `409 {"error":"shipment cannot be dispatched"}` a shipment that is no longer dispatchable answers (`test/validation.test.js`). No known conflict-behaviour gap remains.
