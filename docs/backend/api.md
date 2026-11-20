# Backend API

The HTTP contract for **catalog-service** and **order-service** in the backend phases (B1–B7). auth-service doesn't
change ([contracts.md](../contracts.md) §6). Once the services exist, their zod schemas are the source of truth and
`openapi.json` is generated from them ([OpenAPI snapshot](#openapi-snapshot)); until then this page is. If code and this
page disagree, fix one of them in the same change.

Read it with:

- [README.md](README.md): scope, decisions and the phase checklist.
- [database.md](database.md): tables, the `product_search` view, constraints, status transitions and migrations.
- [integration.md](integration.md): web-kit 0.2.0's clients (`catalogFetch`, `serviceFetch`) and what each zone calls.
- [deployment.md](deployment.md): env rendering, the `internal-api-token` secret, healthchecks and the rollout.
- [execution-plan.md](execution-plan.md): which phase builds which endpoint, and the tests that gate it.

## Contents

- [Conventions](#conventions): paths, JSON, errors, pagination, ownership, idempotency, request ids, caching, rate
  limits, auth, service-to-service calls, configuration, health and readiness, OpenAPI
- [Shared types](#shared-types)
- [catalog-service](#catalog-service): public reads, admin, the internal reservation API
- [order-service](#order-service): cart, wishlist, addresses, orders (the place-order saga and the reconciler),
  returns, guest tracking, demo orders, admin

## Conventions

### Paths

| Prefix | Owner | Reached by |
|---|---|---|
| `/api/catalog/*` | catalog-service | Browsers through Caddy; zones and order-service on the compose network |
| `/api/orders/*` | order-service | Browsers through Caddy; zones on the compose network, including the zone proxy's cart merge |
| `/internal/*` | catalog-service | order-service only. Mounted at the **app root**, never under `/api/catalog`, so Caddy can't route it |
| `/readyz` | each service | Docker healthchecks on `127.0.0.1:4000`; Caddy doesn't route it |
| `/healthz`, `/api/<svc>/healthz` | each service | Unchanged ([contracts.md](../contracts.md) §2) |

Server-side callers use these base URLs. Both are required in production, where nothing falls back to localhost:

| Variable | Used by | Local | Production |
|---|---|---|---|
| `CATALOG_INTERNAL_URL` | zones, order-service | `http://localhost:4001` | `http://catalog-service:4000` |
| `ORDER_INTERNAL_URL` | zones | `http://localhost:4002` | `http://order-service:4000` |

Both services mount their middleware in this order. The helper signatures are service-kit 0.2.0's to settle; the order
is the contract:

```ts
app.set("trust proxy", "uniquelocal");               // req.ip = the X-Forwarded-For value Caddy sets
app.use(httpLogger(logger));                          // X-Request-Id, one log line per request
app.use(healthRouter({ service, sha: env.GIT_SHA, path: ["/healthz", "/api/<svc>/healthz"] }));  // unchanged
app.use(readinessRouter({ service, sha: env.GIT_SHA, pool }));    // GET /readyz
app.use(noStore);                                     // Cache-Control: private, no-store on every later response
app.use(requireJson, requireSameOrigin(env.PUBLIC_URL), express.json({ limit: "100kb" }));

// catalog-service
app.use("/internal", internalAuth({ token: env.INTERNAL_API_TOKEN }), internalRouter);
app.use("/api/catalog/admin", catalogAdminRouter);    // first line: router.use(requireAdmin({ authInternalUrl }))
app.use("/api/catalog", catalogPublicRouter);         // /products/batch registered before /products/:id

// order-service
app.use("/api/orders/admin", ordersAdminRouter);      // first line: router.use(requireAdmin({ authInternalUrl }))
app.use("/api/orders", ordersPublicRouter);           // POST /cart/price, POST /track
if (env.DEMO_ORDERS_ENABLED) app.use("/api/orders", demoOrdersRouter);   // POST /demo-orders, behind requireUser
app.use("/api/orders", ordersUserRouter);             // first line: router.use(requireUser(...)); /:orderNumber last

app.use(notFoundHandler);
app.use(errorHandler);                                // runs every non-AppError through toAppError first
```

Express 5 has no inline regex in route paths (`/:id(\d+)` is gone), so literal routes are registered before
parameter routes and ids are checked in the handlers.

### Requests and responses

- Bodies are JSON with camelCase keys. Query parameters are camelCase too (`pageSize`, `orderNumber`).
- A POST, PUT, PATCH or DELETE with a body must send `Content-Type: application/json` (`requireJson`, otherwise 415
  `unsupported_media_type`). Bodies are capped at 100 kB (413 `payload_too_large`).
- Request bodies and query strings are validated with `z.strictObject` schemas, so an unknown key is a 400
  `validation_failed`. That is how `PATCH /admin/products/:id` refuses `stock`.
- **Money** is integer cents in fields ending in `Cents`, with `currency: "USD"` on every object that carries money at
  its top level. Tax is `Math.round(subtotalCents * 8 / 100)`. For an integer `n`, `8n / 100` is never exactly half a
  cent, so the rounding is unambiguous and matches today's totals. Delivery is always 0.
- **Ids.** Product ids are integers sent as strings (`"1"` to `"999999999"`, pattern `^[1-9]\d{0,8}$`). Orders are
  addressed by `orderNumber` (`"1002"`, same pattern), never by their UUID, which never leaves order-service. Return
  numbers are `"R" + n` (`"R1001"`). Addresses, order items and returns use UUIDs. Better Auth user ids (32 characters)
  appear only in admin responses.
- **Malformed path ids** (`/products/abc`, `/addresses/not-a-uuid`) answer 404 `not_found` before any query runs, never
  400 or 500. The internal routes are the exception: they answer 400 `validation_failed`.
- **Times** are ISO 8601 UTC timestamps with milliseconds (`"2026-10-17T09:30:00.000Z"`). Calendar dates are
  `YYYY-MM-DD` in UTC (`estimatedDelivery`).
- **Absent or null.** Optional descriptive fields are left out when empty (`colour`, `last4`). Facts that haven't
  happened, or values that may not exist, are `null` (`shippedAt`, `compareAtCents`).
- **Statuses** are sent exactly as stored (`in-transit`, `doesnt_fit`); there is no second spelling.
- Successful writes answer 200 with the changed resource, 201 when they create one (an order, a return, a product, demo
  orders), and 204 for `DELETE /addresses/:id`.

### Errors

Every error body is service-kit's envelope:

```json
{
  "error": {
    "code": "validation_failed",
    "message": "Some fields are missing or invalid.",
    "issues": [
      { "location": "body", "path": "lines.0.qty", "message": "Too big: expected number to be <=10", "code": "too_big" }
    ]
  }
}
```

- `code` is lower-case snake_case. Clients branch on the HTTP status and `code` only. `message` is for developers and
  logs; zones show their own copy.
- Per-code details sit next to `code` and `message` (service-kit's `errorBody` spreads them in). `issues` is
  `{ location: "params" | "query" | "body" | "headers", path, message, code }[]`; `"headers"` is used only for
  `Idempotency-Key`, which the handler checks itself and reports through `AppError` details.
- Every 503 also sends `Retry-After: 5`. A 429 sends `Retry-After` with the seconds left in its window.

#### Error codes

| Status | Code | Raised by | Details |
|---|---|---|---|
| 400 | `validation_failed` | `validate()` on params, query and body; handler checks (`Idempotency-Key`, product `path`, `compareAtCents`, colour names) | `issues` |
| 400 | `invalid_json` | body-parser: the body isn't JSON | — |
| 400 | `bad_request` | body-parser: any other client error | — |
| 401 | `unauthorized` | `requireUser`, `requireAdmin`: no valid session | — |
| 401 | `internal_unauthorized` | `internalAuth()`: `X-Internal-Token` missing or wrong | — |
| 403 | `forbidden` | `requireAdmin`: signed in without an admin role | — |
| 403 | `bad_origin` | `requireSameOrigin`: a write from another origin | — |
| 404 | `not_found` | unknown route; an unknown, hidden (`draft`, `pending`, `failed`) or someone else's resource; a malformed path id; a `/track` miss | — |
| 409 | `conflict` | `toAppError`: a unique violation (23505) the route doesn't handle itself | — |
| 409 | `out_of_stock` | reserve; place order; admin stock delta | `lines: { productId, available }[]`, or `stock` for the delta |
| 409 | `price_changed` | place order (the expected total differs); reserve (a unit price differs) | `totalCents`, or `lines: { productId, priceCents }[]` |
| 409 | `unavailable` | place order (a blocked line, or an empty cart); single-line cart add; wishlist save; reserve; demo orders | `lines` on place order and reserve |
| 409 | `line_max_qty` | single-line `POST /cart/items`: the line is already at 10 | `productId`, `colour?`, `qty` |
| 409 | `cart_full` | single-line `POST /cart/items`: a new line when the cart has 50 | `maxLines: 50` |
| 409 | `wishlist_full` | `PUT /wishlist/:productId` with 100 saved | `maxItems: 100` |
| 409 | `already_returned` | `POST /returns`: the item has a return that isn't `rejected` | `orderItemId` |
| 409 | `not_eligible` | `POST /returns`: not delivered, or delivered more than 30 days ago | `reason: "not_delivered" \| "window_closed"` |
| 409 | `invalid_transition` | admin status changes: the conditional UPDATE matched 0 rows | `status` (the current one), `allowedTransitions` |
| 409 | `reservation_released` | reserve (internal only): the order's reservation was already released | `orderId` |
| 413 | `payload_too_large` | body-parser: over 100 kB | — |
| 415 | `unsupported_media_type` | `requireJson` | — |
| 422 | `constraint_violation` | `toAppError`: a foreign key (23503) or check (23514) violation | — |
| 429 | `rate_limited` | `POST /track` limits | `retryAfterSeconds` |
| 500 | `internal_error` | anything unexpected (logged with the request id) | — |
| 503 | `auth_unavailable` | `requireUser`, `requireAdmin`: auth-service timed out or answered 429 or 5xx | — |
| 503 | `db_busy` | `toAppError`: SQLSTATE 40P01, 40001, 55P03 or 57014 | — |
| 503 | `busy` | order-service: a catalog-service call timed out, couldn't connect or answered 5xx (place order, cart pricing, wishlist save, demo orders) | — |

The skeleton's `not_implemented` (501) disappears with the skeleton routes.

Default messages for the new codes (the existing ones keep service-kit's wording):

| Code | Message |
|---|---|
| `internal_unauthorized` | Internal token missing or invalid. |
| `conflict` | That conflicts with something that already exists. |
| `out_of_stock` | Some items don't have enough stock. (Admin delta: Stock can't go below zero.) |
| `price_changed` | Prices changed. Review your order and try again. |
| `unavailable` | Some items can't be ordered right now. (Cart add and wishlist: This product is no longer available. Empty cart: Your cart is empty.) |
| `line_max_qty` | You already have the maximum of 10 in your cart. |
| `cart_full` | Your cart is full. Remove something to make room for this. |
| `wishlist_full` | Your wishlist is full. Remove something to make room for this. |
| `already_returned` | A return is already open for this item. |
| `not_eligible` | This item can't be returned. |
| `invalid_transition` | That status change isn't allowed from the current status. |
| `reservation_released` | This reservation was already released. |
| `constraint_violation` | That change breaks a data rule. |
| `rate_limited` | Too many attempts. Please try again later. |
| `db_busy` | The database is busy. Please try again in a moment. |
| `busy` | We couldn't complete that just now. Please try again in a moment. |

#### Postgres errors

drizzle-orm 0.45 wraps every driver error in `DrizzleQueryError`: the SQLSTATE and constraint name sit on `err.cause`,
and the message includes the bound parameters. service-kit 0.2.0's `toAppError(err)` unwraps it and maps by SQLSTATE,
plus the constraint name where a route needs it:

| SQLSTATE | Meaning | Answer |
|---|---|---|
| 23505 | unique violation | 409 `conflict` |
| 23503, 23514 | foreign key, check | 422 `constraint_violation` |
| 40P01, 40001, 55P03, 57014 | deadlock, serialization failure, lock not available, statement timeout | 503 `db_busy` |
| anything else | | 500 `internal_error` |

- Postgres message, detail and hint text are never sent to the client.
- Routes catch their own named conflicts first: the `(user_id, idempotency_key)` unique key on `orders` (re-read and
  resume, never a 409) and `returns_one_open_per_item` (409 `already_returned`). The address upsert in place order uses
  `ON CONFLICT` inside a savepoint, so it never surfaces an error.
- Short transactions that lock rows (reserve, release, promote, admin stock delta) retry once on 40P01 or 40001 before
  answering 503.

#### Logging

- `createLogger` gets an `err` serializer that drops a `DrizzleQueryError`'s parameters and trims its message to
  `Failed query: <sql>`, keeping the SQLSTATE and constraint name.
- The redact paths gain `req.headers["x-internal-token"]` and `headers["x-internal-token"]`.
- `maskEmail` (`"priya@example.com"` → `"pr***@example.com"`) moves from auth-service into service-kit. Every log line
  that carries an email uses it.
- Never logged: request bodies, query strings (already true today), addresses and phone numbers, the internal token,
  and the email submitted to `POST /track`, not even masked.
- Tests: a wrapped 23505 maps to 409, and a logged `DrizzleQueryError` contains no parameters.

### Pagination

List endpoints take `page` and `pageSize` and answer `Page<T>`:

```ts
const pageQuery = (maxPageSize: 48 | 200) => ({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(maxPageSize).default(12),
});

type Page<T> = { items: T[]; total: number; page: number; pageCount: number };
```

- `pageSize` defaults to 12 and is capped at 48; admin lists allow 200. A `pageSize` out of range is a 400.
- `pageCount = max(1, ceil(total / pageSize))`, and the page is **clamped**: a `page` past the end answers the last page
  and reports that page number. An empty result is `{ "items": [], "total": 0, "page": 1, "pageCount": 1 }`.
- Every list has a total order (it ends in a unique tie-break), so pages never overlap or skip rows.

| Paginated | Bounded, not paginated |
|---|---|
| `GET /api/catalog/products`, `GET /api/orders`, `GET /api/orders/returns`, every admin list | departments, batch (≤ 100 ids), refine, cart (≤ 50 lines), wishlist (≤ 100), addresses, eligible returns |

### Ownership rule

- The user id comes only from `res.locals.user.id`, set by `requireUser`. Never from a body, query, path or cookie.
  Orders snapshot `user_id` and `email` from the session when they are inserted.
- Every read or write of a user-owned row puts the owner predicate in the **same SQL statement**:
  - `cart_items` and `wishlist_items`: `WHERE user_id = $me` on every statement.
  - Addresses UPDATE and DELETE: `WHERE id = $id AND user_id = $me`, including the UPDATE that clears the old default.
  - `GET /:orderNumber`: `WHERE order_number = $n AND user_id = $me`.
  - `POST /returns`: the `INSERT … SELECT` joins `order_items` to `orders ON user_id = $me`.
  - `GET /returns`, `GET /returns/eligible`, `GET /api/orders`: `WHERE user_id = $me`.
- Never read a row by id and then compare its `user_id` in code.
- A resource the caller doesn't own answers 404 `not_found`, exactly like a missing one. Never 403.
- Each admin router mounts `requireAdmin` once with `router.use`, not per handler. Admin handlers have no owner
  predicate. Admin zone pages and Server Actions keep calling web-kit's `requireAdmin()` themselves.
- B3's definition of done: a two-user test (user B gets 404, or nothing changes) for every `:id` and `:orderNumber`
  route, `POST /returns` and `POST /cart/merge`.

### Idempotency

| Operation | Behaviour on a repeat |
|---|---|
| `POST /api/orders` | `Idempotency-Key: <checkoutId>`; `(user_id, idempotency_key)` is unique. A repeat returns the placed order (200) or resumes a pending one. Failed attempts null the key, so the same key can be used again |
| `PUT /internal/stock/reservations/:orderId` | Keyed by the order id; a repeat returns the stored outcome without touching stock |
| `POST /internal/stock/reservations/:orderId/release` | Keyed by the order id; restocks once, then answers 200 without changes; leaves a tombstone if nothing was reserved |
| `PUT /cart/items`, `POST /cart/merge`, `PUT` and `DELETE /wishlist/:productId`, `PATCH /addresses/:id` | Naturally idempotent |
| `POST /returns` | A repeat gets 409 `already_returned` (unique index) |
| Admin status changes | A repeat gets 409 `invalid_transition` (conditional UPDATE) |
| `POST /cart/items`, `POST /admin/products`, `POST /admin/products/:id/stock`, `POST /demo-orders` | **Not** idempotent: a repeat adds, creates or adjusts again. Callers never retry them automatically |

### Request ids

- Both services run service-kit's `httpLogger`: an incoming `X-Request-Id` matching `^[\w.-]{1,100}$` is reused,
  anything else is replaced with a UUID. The id is echoed on the response and is on every log line of the request.
- `serviceClient()` forwards the current request's id on every call to another service (the catalog batch, reserve
  and release). The reconciler makes one id per run.
- web-kit's `serviceFetch` forwards the incoming request's `X-Request-Id` when the zone received one. `catalogFetch`
  never sends it, because Next 16 puts request headers in the fetch-cache key.

### Caching

| Route group | `Cache-Control` |
|---|---|
| catalog public reads (`/departments`, `/products`, `/products/batch`, `/products/:id`, `/search/refine`), 200 responses | `public, max-age=30, stale-while-revalidate=60` |
| everything else in both services: admin, internal, every `/api/orders/*` route (public ones included), errors from public reads | `private, no-store` |
| `/healthz`, `/api/<svc>/healthz`, `/readyz` | `no-store` |

- An app-level middleware sets `private, no-store` before routing; public read handlers overwrite it just before they
  send a 200.
- CloudFront doesn't cache `/api/*` (the default behaviour is CachingDisabled). The public header serves browsers that
  call the API directly; web-kit's `catalogFetch` caches for 30 s on its own (`next: { revalidate: 30 }`, no tags,
  because each zone is a separate Next process).
- Stock on the product page can therefore be up to 30 s stale. Place order is authoritative.

### Rate limits

Only `POST /api/orders/track` is limited in this phase ([details](#post-apiorderstrack)): 10 requests per IP per 15
minutes, and 5 failed attempts per order number per 15 minutes. Sign-in is protected by Better Auth's own limits. The
counters live in memory in the one order-service container, in service-kit's capped limiter: a `Map` of at most about
10,000 keys that evicts the oldest key when full, with a TTL sweep every 60 s on an unref'd timer.

### Auth model

| Guard | Applies to | Answers |
|---|---|---|
| none | catalog public reads, `POST /api/orders/cart/price`, `POST /api/orders/track` | — |
| `requireUser` | every `/api/orders/*` route that is neither public nor admin | 401 `unauthorized`, 503 `auth_unavailable` |
| `requireAdmin` | `/api/catalog/admin/*`, `/api/orders/admin/*` | 401 `unauthorized`, 403 `forbidden`, 503 `auth_unavailable` |
| `internalAuth()` | `/internal/*` | 401 `internal_unauthorized` |
| `requireSameOrigin` + `requireJson` | every POST, PUT, PATCH and DELETE | 403 `bad_origin`, 415 `unsupported_media_type` |

- `requireUser` and `requireAdmin` are service-kit's. They call
  `GET {AUTH_INTERNAL_URL}/api/auth/get-session?disableRefresh=true` with the caller's `Cookie` and `X-Forwarded-For`
  (3 s timeout) and put the user in `res.locals.user`. auth-service timing out or answering 429 or 5xx is
  "unavailable", never "signed out". Admin means `hasAdminRole(user.role)` (a comma-separated role string).
- Zones call order-service and the catalog admin routes with web-kit's `serviceFetch`, which forwards the browser's
  `Cookie` and `X-Forwarded-For` and sends `Origin: PUBLIC_URL`. A browser calling `/api/*` through Caddy works the same
  way, because the session cookie is same-origin.
- `requireSameOrigin` rejects a write whose `Origin` (or else `Referer`) isn't `PUBLIC_URL`'s origin, and a write that
  carries a `Cookie` with neither header. A write with no cookie and no origin passes. That is how order-service's
  internal calls get through, and why `/internal/*` needs its own token.
- Both services call `app.set("trust proxy", "uniquelocal")`. Caddy and the zones reach the services from private
  compose addresses, so `req.ip` becomes the single viewer address that Caddy writes into `X-Forwarded-For` and the
  zones forward. Without it, `req.ip` would be a zone container and one scanner could lock every shopper out of
  `/track`.

### Service-to-service calls

| Caller | Call | Auth | Timeout | On failure |
|---|---|---|---|---|
| zones (`catalogFetch`) | catalog public GETs | none; no cookie or request headers | [integration.md](integration.md) | page error boundary |
| zones (`serviceFetch`) | `/api/orders/*`, `/api/catalog/admin/*` | forwarded `Cookie` | [integration.md](integration.md); at least 15 s for `POST /api/orders` | per screen ([integration.md](integration.md)) |
| zone proxy | `POST /api/orders/cart/merge` | forwarded `Cookie` | 2 s | keep the `cart` cookie and retry on the next request |
| order-service | `GET /api/catalog/products/batch` | none | 3 s | 503 `busy` |
| order-service | `PUT /internal/stock/reservations/:orderId` | `X-Internal-Token` | 5 s | the [place-order saga](#the-place-order-saga) decides |
| order-service | `POST /internal/stock/reservations/:orderId/release` | `X-Internal-Token` | 5 s | `stock_release_pending` stays set; the [reconciler](#reconciler) retries |
| both services | auth-service `get-session` | forwarded `Cookie` | 3 s | 503 `auth_unavailable` |

- **`serviceClient()`** (service-kit 0.2.0) is the services' fetch wrapper: base URL, per-call timeout, JSON in and
  out, `redirect: "manual"`, and the current `X-Request-Id`. It attaches `X-Internal-Token` only to calls to
  `CATALOG_INTERNAL_URL` + `/internal/*`, and sends no cookie on those.
- **`internalAuth()`** (service-kit 0.2.0) compares the SHA-256 digests of the received token and `INTERNAL_API_TOKEN`
  with `crypto.timingSafeEqual` (equal-length digests, so the token's length doesn't leak). A missing or wrong token
  answers 401 `internal_unauthorized` and is logged at warn without the token.
- **It fails closed.** Both services' zod env require `INTERNAL_API_TOKEN` in production, at least 32 characters, so a
  production service refuses to start without it. Outside production both fall back to the same built-in development
  token. In production it comes from the SSM SecureString `/nextshop/prod/internal-api-token`.
- **Rotation:** change the SSM parameter, run the host sync, then recreate catalog-service and order-service back to
  back ([deployment.md](deployment.md)).
- A test asserts that `/api/catalog/internal/...` answers 404, so the internal router can't be reached through Caddy.

### Configuration

New variables in this phase. `DATABASE_URL`, `AUTH_INTERNAL_URL`, `PUBLIC_URL`, `LOG_LEVEL`, `GIT_SHA` and `PORT` are
unchanged ([contracts.md](../contracts.md) §3, [deployment.md](deployment.md)).

| Variable | Service | Rule |
|---|---|---|
| `CATALOG_INTERNAL_URL` | order-service, zones | http(s) URL. Required in production (`http://catalog-service:4000`); local default `http://localhost:4001` |
| `ORDER_INTERNAL_URL` | zones | http(s) URL. Required in production (`http://order-service:4000`); local default `http://localhost:4002` |
| `INTERNAL_API_TOKEN` | catalog-service, order-service | At least 32 characters. Required in production (SSM `internal-api-token`); outside production both services fall back to the same built-in development token (itself at least 32 characters, since `internalAuth()` rejects shorter ones) |
| `DEMO_ORDERS_ENABLED` | order-service | `true` or `false`, default `false`. `POST /api/orders/demo-orders` exists only when it is `true`; dev and CI set it, render-env never does |

### Health and readiness

- Unchanged: `GET /healthz` and `GET /api/<svc>/healthz` answer `{"ok":true,"service":"<name>","sha":"<GIT_SHA>"}` with
  `Cache-Control: no-store`. They say the process is up, and the deploy workflow checks the SHA through CloudFront.
- New: `GET /readyz` at each service's root, from service-kit's `readinessRouter()`. It runs `SELECT 1` on the
  service's own pool with a 2 s timeout and checks nothing else: never catalog-service or auth-service, so one
  service's outage can't make Docker restart another.

| Result | Status | Body |
|---|---|---|
| The database answered | 200 | `{"ok":true,"service":"catalog-service","sha":"<GIT_SHA>"}` |
| An error, or no answer within 2 s | 503 | `{"ok":false,"service":"catalog-service","sha":"<GIT_SHA>"}` |

- `Cache-Control: no-store`. Caddy doesn't route `/readyz`; the compose healthcheck calls
  `http://127.0.0.1:4000/readyz` ([deployment.md](deployment.md)).
- service-kit 0.2.0's `isHealthCheck` also matches `/readyz`, so Docker's polls stay out of the logs.

### OpenAPI snapshot

- Each service commits an `openapi.json` (OpenAPI 3.1) at its repo root. `test/openapi.test.ts` generates it from the
  same zod schemas the routes validate with (zod 4's `z.toJSONSchema()`), covering every route under `/api/<svc>`.
  `/internal/*`, `/readyz` and the root `/healthz` are left out.
- `UPDATE_OPENAPI=1 npm test` rewrites the file. A plain `npm test`, which CI runs, fails when the generated document
  differs from the committed one.
- **Served for the API docs.** While `API_DOCS_ENABLED` is on, each service answers `GET /api/<svc>/openapi.json`
  with the committed file. The flag defaults to on outside production and to off in production. The route is mounted
  after the guards and before the routers, so it needs no session. It is `private, no-store` and not in the document
  itself. Off, the path is like any other unknown one under `/api/<svc>`.
- **auth-service** has no committed document. Its `GET /api/auth/openapi.json`, behind the same flag, is Better
  Auth's `openAPI` plugin output, corrected at runtime (auth-service README, "API docs").
- **Swagger UI.** The dev gateway serves Swagger UI over all three documents at `/api/docs`
  ([local-dev.md](../local-dev.md#api-docs)). Production gateways don't route `/api/docs`.
- Recommended shape: each module exports its route definitions (method, path, guard, params, query and body schemas,
  and response schemas by status); the router and the OpenAPI test both read them, so the document can't drift.
- web-kit validates responses with zod schemas that mirror these shapes (`src/api/catalog.ts`, `src/api/orders.ts`).
  A response change updates `openapi.json` and web-kit in the same release.

## Shared types

TypeScript views of the JSON. Request schemas are written as zod next to each endpoint.

```ts
// Scalars
type Cents = number;          // integer US cents; every money field ends in "Cents"
type IsoTimestamp = string;   // UTC, e.g. "2026-10-17T09:30:00.000Z"
type IsoDate = string;        // UTC calendar date, e.g. "2026-10-22"
type Uuid = string;
type ProductId = string;      // "1" … "999999999": an integer identity, sent as a string
type OrderNumber = string;    // "1002": from order_number_seq (starts at 1002), sent as a string; may have gaps
type ReturnNumber = string;   // "R1001": "R" + return_number_seq (starts at 1001)

type Page<T> = { items: T[]; total: number; page: number; pageCount: number };

// Catalog
type Colour = { name: string; hex: string };          // hex "#171717", lower-case
type ProductStatus = "draft" | "active" | "archived";

type Product = {
  id: ProductId;
  name: string;
  brand: string;
  priceCents: Cents;
  compareAtCents: Cents | null;   // the pre-sale price; null when not on sale; always > priceCents
  currency: "USD";
  rating: number;                 // 0.0–5.0, one decimal; read-only
  reviewCount: number;            // read-only
  path: string[];                 // slugs: [department, category] or [department, category, subcategory]
  colours: Colour[];              // display order; [] when the product has none
  imageUrl: string | null;        // always null for now (placeholder images)
  status: "active" | "archived";  // public reads never return drafts
  stock: number;                  // units that can be bought now; reservations are already deducted
};

type AdminProduct = Omit<Product, "status"> & {
  status: ProductStatus;
  createdAt: IsoTimestamp;
  updatedAt: IsoTimestamp;
};

// Cart
type Availability = "in_stock" | "low_stock" | "out_of_stock" | "unavailable";

type CartProduct = Pick<Product, "id" | "name" | "brand" | "priceCents" | "compareAtCents" | "status" | "colours">;

type CartLine = {
  productId: ProductId;
  colour?: string;                // absent = no colour ('' in cart_items)
  qty: number;                    // 1–10
  product: CartProduct | null;    // null when the catalog doesn't return the product (unknown id or draft)
  lineTotalCents: Cents;          // priceCents × qty, shown even on blocked lines; 0 when product is null
  availability: Availability;
  available: number;              // units of this product in stock now; 0 when unavailable
};

type Cart = {
  lines: CartLine[];
  units: number;                  // sum of qty over every line: the header's "Cart · n"
  subtotalCents: Cents;           // counted lines only (blocked lines are left out)
  taxCents: Cents;                // Math.round(subtotalCents * 8 / 100)
  totalCents: Cents;              // subtotalCents + taxCents; delivery is free
  currency: "USD";
  canCheckout: boolean;           // at least one line, and no blocked line
};

// Orders
type PaymentMethod = "card" | "upi" | "netbanking";
type OrderStatus = "processing" | "in-transit" | "delivered" | "cancelled";   // pending and failed are never sent
type EventActor = "user" | "admin" | "system";
type ShipTo = { name: string; line1: string; city: string; postcode: string; phone: string };

type OrderItem = {
  id: Uuid;
  productId: ProductId;
  name: string;                   // snapshot at placement
  colour?: string;
  qty: number;
  unitPriceCents: Cents;          // snapshot at placement
  lineTotalCents: Cents;          // unitPriceCents × qty
};

type Order = {
  orderNumber: OrderNumber;
  status: OrderStatus;
  email: string;                  // the session email at placement
  placedAt: IsoTimestamp;
  estimatedDelivery: IsoDate;     // the placed date (UTC) + 5 days
  shippedAt: IsoTimestamp | null;
  deliveredAt: IsoTimestamp | null;
  cancelledAt: IsoTimestamp | null;
  items: OrderItem[];             // in cart line order at placement
  subtotalCents: Cents;
  taxCents: Cents;
  deliveryCents: Cents;           // 0
  totalCents: Cents;              // subtotalCents + taxCents + deliveryCents
  currency: "USD";
  shipTo: ShipTo;
  payment: { method: PaymentMethod; last4?: string };   // last4 only for cards; no other card data exists
};

type OrderEvent = { status: OrderStatus; actor: EventActor; note: string | null; at: IsoTimestamp };

// Returns
type ReturnReason = "changed_mind" | "damaged" | "not_as_described" | "wrong_item" | "doesnt_fit";
type RefundMethod = "original" | "credit";
type ReturnStatus = "requested" | "approved" | "rejected" | "received" | "refunded";

type Return = {
  id: Uuid;
  returnNumber: ReturnNumber;
  orderNumber: OrderNumber;
  orderItemId: Uuid;
  productId: ProductId;           // from the order item
  name: string;                   // from the order item
  colour?: string;                // from the order item
  qty: number;                    // always the order item's full quantity
  reason: ReturnReason;
  refundMethod: RefundMethod;
  refundCents: Cents;             // the line plus its tax
  currency: "USD";
  status: ReturnStatus;
  requestedAt: IsoTimestamp;
  approvedAt: IsoTimestamp | null;
  rejectedAt: IsoTimestamp | null;
  receivedAt: IsoTimestamp | null;
  refundedAt: IsoTimestamp | null;
};

type ReturnEvent = { status: ReturnStatus; actor: EventActor; note: string | null; at: IsoTimestamp };

// Addresses
type Address = {
  id: Uuid;
  name: string;
  line1: string;
  city: string;
  postcode: string;
  phone: string;
  isDefault: boolean;
  lastUsedAt: IsoTimestamp;
};
```

Return reasons map to the form's labels (web-kit defines the mapping once, [integration.md](integration.md)):

| Slug | Label |
|---|---|
| `changed_mind` | Changed my mind |
| `damaged` | Arrived damaged or faulty |
| `not_as_described` | Not as described |
| `wrong_item` | Wrong item sent |
| `doesnt_fit` | Doesn't fit |

## catalog-service

Owns `catalog_db`: departments, categories, products, colours, stock and reservations. Tables and the
`product_search` view are in [database.md](database.md).

### catalog-service routes

| Method | Path | Auth | `Cache-Control` |
|---|---|---|---|
| GET | `/api/catalog/departments` | public | `public, max-age=30, stale-while-revalidate=60` |
| GET | `/api/catalog/products` | public | `public, max-age=30, stale-while-revalidate=60` |
| GET | `/api/catalog/products/batch` | public | `public, max-age=30, stale-while-revalidate=60` |
| GET | `/api/catalog/products/:id` | public | `public, max-age=30, stale-while-revalidate=60` |
| GET | `/api/catalog/search/refine` | public | `public, max-age=30, stale-while-revalidate=60` |
| GET | `/api/catalog/admin/products` | admin | `private, no-store` |
| POST | `/api/catalog/admin/products` | admin | `private, no-store` |
| GET | `/api/catalog/admin/products/:id` | admin | `private, no-store` |
| PATCH | `/api/catalog/admin/products/:id` | admin | `private, no-store` |
| POST | `/api/catalog/admin/products/:id/stock` | admin | `private, no-store` |
| GET | `/api/catalog/admin/stats` | admin | `private, no-store` |
| PUT | `/internal/stock/reservations/:orderId` | `X-Internal-Token` | `private, no-store` |
| POST | `/internal/stock/reservations/:orderId/release` | `X-Internal-Token` | `private, no-store` |
| GET | `/readyz` | none; not routed by Caddy | `no-store` ([Health and readiness](#health-and-readiness)) |
| GET | `/healthz`, `/api/catalog/healthz` | none | `no-store` (unchanged) |

Public lists and counts include only `active` products. `GET /products/:id` and `GET /products/batch` also return
`archived` products, flagged by `status`. Drafts are visible only to admins.

### Public reads

#### GET /api/catalog/departments

The taxonomy with active-product counts at all three levels.

| | |
|---|---|
| Auth | public |
| Request | no parameters |
| 200 | `DepartmentsResponse` |
| Errors | 503 `db_busy` |

```ts
type DepartmentsResponse = {
  departments: Array<{
    slug: string;
    name: string;
    featured: boolean;
    count: number;
    categories: Array<{
      slug: string;
      name: string;
      count: number;
      subcategories: Array<{ slug: string; name: string; count: number }>;   // [] when the category has none
    }>;
  }>;
};
```

- Departments, categories and subcategories come back in `position` order, which the seed copies from web-kit's
  `commerce/taxonomy.ts`. Every node is listed, including those with a count of 0.
- `count` is the number of `active` products under the node. A subcategory counts its own products. A category counts
  its own plus its subcategories' (products sit only on leaf categories, so one of the two is always 0). A department
  counts all of its categories.
- The tree equals `taxonomy.ts`: slugs, names, order, `featured` and nesting, with web-kit's absent `subcategories` sent
  as `[]`. `taxonomy.ts` stays the single source; B6's taxonomy check compares the two, ignoring counts.
- Zones use the counts for the department list on `/products` and the no-results rail on `/search` (level 1), and for
  `CategoryNav` on category pages (levels 2 and 3). Labels and links still come from web-kit's static taxonomy.
- Reference query: active products per leaf from `product_search`, added up to the category and department levels in
  code ([database.md](database.md#catalog-read-queries)).

Example, abbreviated to one department and two of its categories (counts as seeded, with every product active):

```json
{
  "departments": [
    {
      "slug": "electronics",
      "name": "Electronics",
      "featured": true,
      "count": 26,
      "categories": [
        {
          "slug": "audio",
          "name": "Audio",
          "count": 14,
          "subcategories": [
            { "slug": "headphones", "name": "Headphones", "count": 8 },
            { "slug": "speakers", "name": "Speakers", "count": 3 },
            { "slug": "turntables", "name": "Turntables", "count": 1 },
            { "slug": "amplifiers", "name": "Amplifiers", "count": 2 }
          ]
        },
        { "slug": "cameras", "name": "Cameras", "count": 2, "subcategories": [] }
      ]
    }
  ]
}
```

#### GET /api/catalog/products

The product list behind `/products`, `/category/...`, `/search` and the home page rails.

| | |
|---|---|
| Auth | public |
| Query | `listProductsQuery` below |
| 200 | `ProductList` |
| Errors | 400 `validation_failed`, 503 `db_busy` |

```ts
const listProductsQuery = z.strictObject({
  q: z.string().trim().max(100).default(""),
  path: z.string().regex(/^[a-z0-9-]{1,50}(\/[a-z0-9-]{1,50}){0,2}$/).optional(),  // dept[/cat[/sub]]
  type: z.preprocess(                                                              // repeatable: type=a&type=b
    (value) => (value === undefined ? [] : [value].flat()),
    z.array(z.string().min(1).max(50)).max(20)
  ),
  min: z.coerce.number().int().min(1).optional(),         // cents
  max: z.coerce.number().int().min(1).optional(),         // cents
  rating: z.coerce.number().positive().optional(),        // 4 = "4 stars & up"
  deals: z.enum(["0", "1"]).optional(),                   // "1" = on sale only
  sort: z.enum(["relevance", "price-asc", "price-desc", "rating", "newest", "reviews"]).default("relevance"),
  ...pageQuery(48),
});

type ProductList = Page<Product> & {
  facets: { types: Record<string, number> };   // subcategory slug → count over the base set; non-zero entries only
};
```

**How a request is answered**

1. **Scope:** `status = 'active'`. With `path`, only products whose path starts with those slugs (equality on the
   view's `department_slug`, `category_slug` and `subcategory_slug`): `path=electronics/audio` is every product under
   Audio, at any depth.
2. **Base filters**, all optional and ANDed: the search terms in `q`, `price_cents >= min`, `price_cents <= max`,
   `rating >= rating`, and with `deals=1`, `compare_at_cents IS NOT NULL`. `min` above `max` simply matches nothing.
3. **Type filter:** with one or more `type` values, the product's subcategory slug (`subcategory_slug`) must be one of
   them. Unknown values match nothing; they are not an error.
4. **Total:** the count after steps 1–3.
5. **Sort**, always ending in an `id` tie-break so pages are stable:

   | `sort` | ORDER BY | Where the UI uses it |
   |---|---|---|
   | `relevance` with `q` | `strpos(lower(name), lower(q)) > 0 DESC, id ASC`: the whole trimmed `q`, against the name only | default on `/search` |
   | `relevance` without `q` | `id ASC` | default elsewhere; the home page's "Today's deals" |
   | `price-asc` | `price_cents ASC, id ASC` | sort select |
   | `price-desc` | `price_cents DESC, id ASC` | sort select |
   | `rating` | `rating DESC, review_count DESC, id ASC` | sort select; the home page's "Top rated" link |
   | `newest` | `id DESC` | sort select; "New arrivals" |
   | `reviews` | `review_count DESC, id ASC` | API only: the home page's "Popular right now" (`sort=reviews&pageSize=8`); not in the sort select |

6. **Page:** clamped as in [Pagination](#pagination).
7. **`facets.types`:** counts by subcategory slug over steps 1–2 (the base set: every filter except `type`), so the
   Type facet's counts follow the other active filters. Products without a subcategory aren't counted and zero counts
   are left out; the zone fills in its remaining options from the taxonomy with 0. It is computed on every request, and
   only category pages whose children are types display it. There is no department facet.

**Search terms** (`q`, here and in `GET /search/refine`):

- `q` is trimmed, lower-cased with JavaScript's `toLowerCase()` and split on whitespace (`/\s+/`) into terms.
- **Every** term must match. A term matches when `strpos(search_text, term) > 0`, or when the term with one trailing
  `s` removed matches (`headphones` also tries `headphone`; `wireless` also tries `wireles`).
- `search_text` comes from the `product_search` view ([database.md](database.md)): `lower()` of the name, brand,
  department name, category name and subcategory name joined with spaces, the same text as web-kit's `searchText()`.
  The view joins the taxonomy tables, so renames and re-categorising can't leave it stale.
- No `LIKE`, `ILIKE`, regular expressions or trigram index: `%` and `_` are ordinary characters, and `q=_` matches only
  products whose text contains an underscore.
- An edge case kept for parity: a term that is exactly `s` strips to the empty string, which matches every product, as
  `includes("")` does today.

Worked example: `q=headphone` matches 9 products (the 8 headphones and the Desktop Headphone Amp & DAC). Relevance puts
the names that contain "headphone" first, so the order is ids 3, 7, 14, then 1, 2, 4, 5, 6, 8, and
`facets.types` is `{ "headphones": 8, "amplifiers": 1 }`.

**Parity with today.** These rules reproduce web-kit's `runCatalogQuery` and `matchesQuery` in
`commerce/catalog-query.ts`. There, the scope is in the fixture's id order and `Array.prototype.sort` is stable, so
every tie falls back to `id ASC`; `PAGE_SIZE` is 12; `Math.min(page, pageCount)` clamps; and `base` is the type-facet
set. Parity tests compare ids, `total`, `page`, `pageCount` and type counts with the fixture across a matrix of queries
([execution-plan.md](execution-plan.md), B2).

**What web-kit sends** (`src/api/catalog.ts`, through `catalogFetch`). The zone's URL query is parsed as today with
`parseCatalogQuery`, then mapped so that a hand-edited URL never turns into a 400:

- `min` and `max` in the URL are dollars; web-kit sends `Math.round(dollars * 100)` and drops a value below 1 cent.
- `q` is cut to 100 characters, empty `type` values are dropped, and at most 20 `type` values are sent.
- The category page passes `path`, already resolved by `resolveTaxonomy`; `/products` and `/search` pass none.
- The home page asks for `deals=1&pageSize=4` ("Today's deals") and `sort=reviews&pageSize=8` ("Popular right now").

**Reference SQL.** Illustrative only: every value is a bound parameter, and the WHERE clause is built from the
parameters present ([database.md](database.md#catalog-read-queries) has the base set). Colours for the page's ids come
from one extra query on `product_colours`. The response's `path` array is `[department_slug, category_slug]`, plus
`subcategory_slug` when it isn't NULL.

```sql
-- GET /api/catalog/products?path=electronics/audio&q=wireless headphones&min=5000&rating=4&type=headphones
SELECT id, name, brand, price_cents, compare_at_cents, rating, review_count, stock, status, image_url,
       department_slug, category_slug, subcategory_slug
FROM product_search
WHERE status = 'active'
  AND department_slug = 'electronics' AND category_slug = 'audio'                      -- path
  AND (strpos(search_text, 'wireless') > 0 OR strpos(search_text, 'wireles') > 0)      -- one clause per term
  AND (strpos(search_text, 'headphones') > 0 OR strpos(search_text, 'headphone') > 0)
  AND price_cents >= 5000                                                              -- min
  AND rating >= 4                                                                      -- rating
  AND subcategory_slug = ANY (ARRAY['headphones'])                                     -- type
ORDER BY (strpos(lower(name), 'wireless headphones') > 0) DESC, id ASC                 -- relevance with q
LIMIT 12 OFFSET 0;

-- total: the same WHERE with count(*).
-- facets.types: the same WHERE without the type clause, grouped by subcategory.
SELECT subcategory_slug AS type, count(*)::int AS count
FROM product_search
WHERE status = 'active'
  AND department_slug = 'electronics' AND category_slug = 'audio'
  AND (strpos(search_text, 'wireless') > 0 OR strpos(search_text, 'wireles') > 0)
  AND (strpos(search_text, 'headphones') > 0 OR strpos(search_text, 'headphone') > 0)
  AND price_cents >= 5000
  AND rating >= 4
  AND subcategory_slug IS NOT NULL
GROUP BY subcategory_slug;
```

Example (stock values are illustrative):

```http
GET /api/catalog/products?path=electronics/audio&sort=price-asc&pageSize=2
```

```json
{
  "items": [
    {
      "id": "11", "name": "Smart Speaker Mini", "brand": "Lumen",
      "priceCents": 4900, "compareAtCents": 6900, "currency": "USD", "rating": 4.2, "reviewCount": 3105,
      "path": ["electronics", "audio", "speakers"],
      "colours": [{ "name": "Matte black", "hex": "#171717" }, { "name": "Sand", "hex": "#c9c5bd" }],
      "imageUrl": null, "status": "active", "stock": 25
    },
    {
      "id": "6", "name": "Sport Clip Earphone, sweatproof", "brand": "Northwind",
      "priceCents": 6400, "compareAtCents": null, "currency": "USD", "rating": 4.1, "reviewCount": 1760,
      "path": ["electronics", "audio", "headphones"],
      "colours": [{ "name": "Slate", "hex": "#5c6470" }, { "name": "Matte black", "hex": "#171717" }],
      "imageUrl": null, "status": "active", "stock": 3
    }
  ],
  "total": 14,
  "page": 1,
  "pageCount": 7,
  "facets": { "types": { "headphones": 8, "speakers": 3, "turntables": 1, "amplifiers": 2 } }
}
```

#### GET /api/catalog/products/batch

Several products by id in one call. Registered before `/products/:id`.

| | |
|---|---|
| Auth | public |
| Query | `ids`: 1–100 comma-separated product ids, `^[1-9]\d{0,8}(,[1-9]\d{0,8}){0,99}$` |
| 200 | `{ items: Product[]; missing: ProductId[] }` |
| Errors | 400 `validation_failed`, 503 `db_busy` |

- `items` follow the order of first appearance in `ids`; a repeated id comes back once.
- Active and archived products are returned, archived ones flagged by `status: "archived"`. Unknown ids and drafts are
  listed in `missing`, never as an error.
- Callers: order-service prices carts and checks wishlist saves with it (a plain fetch, with no cookie and no token).
  web-kit loads the wishlist page's product cards with it through `catalogFetch`.

Example, with product 1 archived for the sake of the example:

```http
GET /api/catalog/products/batch?ids=15,999,1
```

```json
{
  "items": [
    {
      "id": "15", "name": "Braided USB-C Cable, 2 m", "brand": "Lumen",
      "priceCents": 1800, "compareAtCents": null, "currency": "USD", "rating": 4.6, "reviewCount": 5120,
      "path": ["electronics", "computers", "accessories"], "colours": [],
      "imageUrl": null, "status": "active", "stock": 120
    },
    {
      "id": "1", "name": "Studio Over-Ear Monitor, matte black", "brand": "Aurelis Audio",
      "priceCents": 24800, "compareAtCents": 29900, "currency": "USD", "rating": 4.4, "reviewCount": 1284,
      "path": ["electronics", "audio", "headphones"],
      "colours": [
        { "name": "Matte black", "hex": "#171717" },
        { "name": "Sand", "hex": "#c9c5bd" },
        { "name": "Slate", "hex": "#5c6470" }
      ],
      "imageUrl": null, "status": "archived", "stock": 40
    }
  ],
  "missing": ["999"]
}
```

#### GET /api/catalog/products/:id

The product page.

| | |
|---|---|
| Auth | public |
| Params | `id`: a product id |
| 200 | `Product` |
| Errors | 404 `not_found` (an unknown, draft or malformed id), 503 `db_busy` |

- Active and archived products are returned with their `status`, so the product page can say "No longer available"
  for an archived product and links from old orders keep working. A draft answers 404 like an unknown id.
- The page builds its breadcrumbs from `path` with web-kit's static taxonomy.
- `stock` may be up to 30 s stale on the page; place order is authoritative.
- Callers, all through web-kit's `getProduct` and `catalogFetch`: the product page and its `generateMetadata`; a
  guest's `addToCart`, which checks the product before writing the `cart` cookie; and the order confirmation page,
  whose "Continue shopping" link goes to the first item's category.

```http
GET /api/catalog/products/15
```

```json
{
  "id": "15", "name": "Braided USB-C Cable, 2 m", "brand": "Lumen",
  "priceCents": 1800, "compareAtCents": null, "currency": "USD", "rating": 4.6, "reviewCount": 5120,
  "path": ["electronics", "computers", "accessories"], "colours": [],
  "imageUrl": null, "status": "active", "stock": 120
}
```

#### GET /api/catalog/search/refine

Per-department match counts for the "Refine within" rail on `/search`.

| | |
|---|---|
| Auth | public |
| Query | `q`: 1–100 characters after trimming, required |
| 200 | `{ departments: { slug: string; name: string; count: number }[] }` |
| Errors | 400 `validation_failed`, 503 `db_busy` |

- Counts `active` products that match `q` under the [search term rules](#get-apicatalogproducts), with no other
  filter, grouped by department (`department_slug`).
- Lists only departments with at least one match, in taxonomy order. An empty list means nothing matched; the zone
  then shows every department from `GET /departments` instead.

```http
GET /api/catalog/search/refine?q=headphone
```

```json
{ "departments": [{ "slug": "electronics", "name": "Electronics", "count": 9 }] }
```

### Admin products and stats

Everything under `/api/catalog/admin` sits behind `requireAdmin`, mounted once on the router, and answers
`Cache-Control: private, no-store`. Admins see every status, drafts included.

Create and patch share these fields:

```ts
const colourInput = z.strictObject({
  name: z.string().trim().min(1).max(40),
  hex: z.string().regex(/^#[0-9a-fA-F]{6}$/),                        // stored lower-case
});

const productFields = {
  name: z.string().trim().min(1).max(120),
  brand: z.string().trim().min(1).max(60),
  path: z.array(z.string().regex(/^[a-z0-9-]{1,50}$/)).min(2).max(3), // must name a leaf category
  priceCents: z.number().int().min(1).max(1_000_000),                // products_price_range: 1 to 1,000,000
  compareAtCents: z.number().int().min(1).max(2_000_000).nullable(),
  status: z.enum(["draft", "active", "archived"]),
  colours: z.array(colourInput).max(12),                             // display order = array order
};

const createProductBody = z.strictObject({
  ...productFields,
  compareAtCents: productFields.compareAtCents.default(null),
  status: productFields.status.default("draft"),
  colours: productFields.colours.default([]),
});

const patchProductBody = z
  .strictObject(productFields)
  .partial()
  .refine((body) => Object.keys(body).length > 0, { message: "Send at least one field." });
```

The handler checks these rules and answers 400 `validation_failed` with an issue on the named field. The database
CHECKs are the backstop and would answer 422 `constraint_violation`.

- `path` names an existing **leaf** category: a subcategory (`["electronics", "audio", "headphones"]`) or a category
  without subcategories (`["home", "kitchen"]`). `["electronics", "audio"]` is refused, because Audio has types. The
  admin form's select is built from web-kit's taxonomy.
- `compareAtCents` is `null` or greater than `priceCents`. On PATCH the check uses the merged values, so a new price at
  or above the stored compare-at price is refused too.
- Colour names are unique within the product, ignoring case.
- `stock`, `rating`, `reviewCount`, `imageUrl` and `id` are not fields; the strict schema refuses them.
- The price cap ($10,000) keeps 50 lines of 10 units well inside 32-bit integer totals.

#### GET /api/catalog/admin/products

| | |
|---|---|
| Query | `page`, `pageSize` (1–200, default 12), `status?`: `draft` \| `active` \| `archived` |
| 200 | `Page<AdminProduct>`, sorted by `id ASC` |
| Errors | 400, 401, 403, 503 `auth_unavailable`, 503 `db_busy` |

The admin products table loads everything with `pageSize=200` and keeps filtering in the browser.

```http
GET /api/catalog/admin/products?pageSize=200
```

```json
{
  "items": [
    {
      "id": "1", "name": "Studio Over-Ear Monitor, matte black", "brand": "Aurelis Audio",
      "priceCents": 24800, "compareAtCents": 29900, "currency": "USD", "rating": 4.4, "reviewCount": 1284,
      "path": ["electronics", "audio", "headphones"],
      "colours": [
        { "name": "Matte black", "hex": "#171717" },
        { "name": "Sand", "hex": "#c9c5bd" },
        { "name": "Slate", "hex": "#5c6470" }
      ],
      "imageUrl": null, "status": "active", "stock": 40,
      "createdAt": "2026-10-17T08:00:00.000Z", "updatedAt": "2026-10-17T08:00:00.000Z"
    },
    "… products 2 to 73, by id"
  ],
  "total": 73,
  "page": 1,
  "pageCount": 1
}
```

#### POST /api/catalog/admin/products

| | |
|---|---|
| Body | `createProductBody` |
| 201 | `AdminProduct` |
| Errors | 400, 401, 403, 403 `bad_origin`, 422, 503 |

- The product and its colours are inserted in one transaction. `stock`, `rating` and `reviewCount` start at 0 and
  `imageUrl` at `null`. Stock then changes only through the stock endpoint.
- The id comes from the identity column. The seed advances its sequence past 72, so the first new product is 73.

```http
POST /api/catalog/admin/products
Content-Type: application/json

{ "name": "Walnut Desk Organiser", "brand": "Hearth", "path": ["office", "desk"], "priceCents": 4500,
  "compareAtCents": null, "status": "draft", "colours": [] }
```

```json
{
  "id": "73", "name": "Walnut Desk Organiser", "brand": "Hearth",
  "priceCents": 4500, "compareAtCents": null, "currency": "USD", "rating": 0, "reviewCount": 0,
  "path": ["office", "desk"], "colours": [], "imageUrl": null, "status": "draft", "stock": 0,
  "createdAt": "2026-10-17T09:30:00.000Z", "updatedAt": "2026-10-17T09:30:00.000Z"
}
```

#### GET /api/catalog/admin/products/:id

| | |
|---|---|
| Params | `id`: a product id |
| 200 | `AdminProduct`, any status (the shape in the `POST` example above) |
| Errors | 401, 403, 404 (unknown or malformed id), 503 |

The product form's edit page (`/admin/products/[id]`) loads it; drafts are included.

```http
GET /api/catalog/admin/products/73
```

The answer is the `AdminProduct` in the `POST` example. An unknown or malformed id gets:

```json
{ "error": { "code": "not_found", "message": "Not found." } }
```

#### PATCH /api/catalog/admin/products/:id

| | |
|---|---|
| Params | `id`: a product id |
| Body | `patchProductBody` |
| 200 | `AdminProduct` |
| Errors | 400, 401, 403, 403 `bad_origin`, 404, 422, 503 |

- Only the fields sent change. `colours` replaces the whole list. `updatedAt` becomes now. The last write wins (one
  admin; no version check).
- PATCH never touches stock. A body with `stock` is a 400.

```http
PATCH /api/catalog/admin/products/73
Content-Type: application/json

{ "status": "active", "colours": [{ "name": "Walnut", "hex": "#6B4F3A" }] }
```

```json
{
  "id": "73", "name": "Walnut Desk Organiser", "brand": "Hearth",
  "priceCents": 4500, "compareAtCents": null, "currency": "USD", "rating": 0, "reviewCount": 0,
  "path": ["office", "desk"], "colours": [{ "name": "Walnut", "hex": "#6b4f3a" }], "imageUrl": null,
  "status": "active", "stock": 0,
  "createdAt": "2026-10-17T09:30:00.000Z", "updatedAt": "2026-10-17T09:42:00.000Z"
}
```

What an edit does elsewhere:

| Change | Effect |
|---|---|
| `status: "archived"` | Leaves lists, search, refine and the department counts. The product page and batch still return it, flagged. Cart lines turn `unavailable`. Wishlist rows stay; the zone shows the card as no longer available. Reserve refuses it |
| `status: "draft"` | Treated like an unknown id by every public read; carts show the line with `product: null`, `unavailable` |
| back to `active` | Everything above reverses |
| a colour removed | Cart lines with that colour turn `unavailable` (they are flagged, never rewritten, because the colour is part of the line's key) |
| a price change | Carts show the new price on their next read. A change after the review page rendered makes place order answer 409 `price_changed` |

#### POST /api/catalog/admin/products/:id/stock

The only way an admin changes stock. Atomic with respect to reservations.

| | |
|---|---|
| Params | `id`: a product id |
| Body | `{ delta, note? }` below |
| 200 | `{ id: ProductId; stock: number }` |
| Errors | 400, 401, 403, 403 `bad_origin`, 404, 409 `out_of_stock` (`stock`: the current value), 503 |

```ts
const stockBody = z.strictObject({
  delta: z.number().int().min(-10_000).max(10_000).refine((n) => n !== 0, { message: "Must not be 0." }),
  note: z.string().trim().max(200).optional(),
});
```

```sql
UPDATE products SET stock = stock + $delta WHERE id = $id AND stock + $delta >= 0 RETURNING stock;
-- 0 rows: SELECT stock FROM products WHERE id = $id. No row: 404. A row: 409 out_of_stock { stock }.
```

- Not idempotent; the admin UI doesn't retry it.
- The note goes into an info log line with the admin's user id, the product id, the delta and the new stock. There is
  no adjustments table.
- Returns never restock automatically; this is how an admin puts a returned item back on sale.

```http
POST /api/catalog/admin/products/6/stock
Content-Type: application/json

{ "delta": -5, "note": "Damaged in the warehouse" }
```

```json
{ "error": { "code": "out_of_stock", "message": "Stock can't go below zero.", "stock": 3 } }
```

#### GET /api/catalog/admin/stats

Numbers for the admin overview.

| | |
|---|---|
| 200 | `CatalogStats` |
| Errors | 401, 403, 503 |

```ts
type CatalogStats = {
  products: { total: number; draft: number; active: number; archived: number };
  departments: number;                   // rows in departments
  featuredDepartments: number;           // featured = true
  outOfStock: number;                    // active products with stock 0
  lowStock: { id: ProductId; name: string; stock: number }[];   // active, stock <= 5; stock ASC, id ASC; at most 20
};
```

Example, after some sales and stock adjustments (the seeded low-stock items are in
[database.md](database.md#the-catalog-seed-migration)):

```json
{
  "products": { "total": 73, "draft": 1, "active": 72, "archived": 0 },
  "departments": 12,
  "featuredDepartments": 6,
  "outOfStock": 1,
  "lowStock": [
    { "id": "22", "name": "35 mm f/1.8 Prime Lens", "stock": 0 },
    { "id": "6", "name": "Sport Clip Earphone, sweatproof", "stock": 3 }
  ]
}
```

### Internal reservation API

order-service's only way to change stock, mounted with `app.use("/internal", internalAuth(), internalRouter)` at the
app root.

- `X-Internal-Token` is required (401 `internal_unauthorized`). There is no session and no cookie.
- Validation errors answer 400 `validation_failed`; the callers are services, so nothing hides behind 404.
- `Cache-Control: private, no-store`. Not in `openapi.json`.
- Tables: `stock_reservations` (`order_id` PK, `status` `reserved` | `released`, `created_at`, `released_at`) and
  `stock_reservation_items` (`order_id`, `product_id`, `qty`) ([database.md](database.md)). There is no held or
  committed state, no expiry and no sweeper; order-service's [reconciler](#reconciler) cleans up.
- Lock order: both endpoints lock `products` rows in ascending id order, so a reserve and a release can't deadlock.
  Both retry once on 40P01 or 40001.

#### PUT /internal/stock/reservations/:orderId

Reserves stock for an order. Idempotent: an existing reservation returns its stored outcome.

| | |
|---|---|
| Params | `orderId`: the order's UUID (`orders.id` in order_db) |
| Body | `reserveBody` below |
| 200 | `{ orderId: Uuid; status: "reserved"; lines: { productId: ProductId; qty: number }[] }`, quantities summed per product |
| Errors | 400 `validation_failed`, 401 `internal_unauthorized`, 409 `unavailable`, 409 `price_changed`, 409 `out_of_stock`, 409 `reservation_released`, 503 `db_busy` |

```ts
const reserveBody = z.strictObject({
  lines: z.array(z.strictObject({
    productId: z.string().regex(/^[1-9]\d{0,8}$/),
    qty: z.number().int().min(1).max(10),
    unitPriceCents: z.number().int().min(1),
  })).min(1).max(50),
});
```

One catalog_db transaction:

1. `INSERT INTO stock_reservations (order_id, status) VALUES ($orderId, 'reserved') ON CONFLICT (order_id) DO NOTHING`.
   If no row was inserted, read the existing header:
   - `reserved`: answer 200 with its stored `stock_reservation_items`. Stock doesn't change, and the request's lines
     aren't compared (an order's items never change after insert).
   - `released`: answer 409 `reservation_released`. A late or repeated reserve after a release is refused.
2. Sum `qty` per product (two colours of one product share its stock), then
   `SELECT id, status, price_cents, stock FROM products WHERE id = ANY($ids) ORDER BY id FOR UPDATE`.
3. Check every product and collect the problems:
   - missing, or `status <> 'active'`: `unavailable`, `lines: [{ productId }]`
   - `price_cents <> unitPriceCents`: `price_changed`, `lines: [{ productId, priceCents }]`
   - `stock < qty`: `out_of_stock`, `lines: [{ productId, available: stock }]`

   If anything was collected, roll back (the header goes too) and answer 409 with the first code in that order,
   listing every offending line for it.
4. For each product in id order: `UPDATE products SET stock = stock - $qty WHERE id = $id AND stock >= $qty`. The rows
   are locked, so this always updates one row; 0 rows would be treated as `out_of_stock`.
5. Insert one `stock_reservation_items` row per product, commit, and answer 200.

Two concurrent reserves for one order serialise on the header's primary key: the second waits, then sees the first
one's stored outcome (or, if the first rolled back, runs normally). A 409 stores nothing. order-service never retries a
reserve after a 409: it fails the order and calls release, which leaves a `released` tombstone.

```http
PUT /internal/stock/reservations/3f9d2c4e-1b7a-4e8f-9c2d-5a6b7c8d9e0f
Content-Type: application/json
X-Internal-Token: <INTERNAL_API_TOKEN>

{
  "lines": [
    { "productId": "1", "qty": 1, "unitPriceCents": 24800 },
    { "productId": "15", "qty": 1, "unitPriceCents": 1800 }
  ]
}
```

```json
{
  "orderId": "3f9d2c4e-1b7a-4e8f-9c2d-5a6b7c8d9e0f",
  "status": "reserved",
  "lines": [{ "productId": "1", "qty": 1 }, { "productId": "15", "qty": 1 }]
}
```

#### POST /internal/stock/reservations/:orderId/release

Returns an order's reserved stock. Idempotent: it restocks exactly once, and leaves a tombstone when nothing was
reserved so that a late reserve is refused.

| | |
|---|---|
| Params | `orderId`: the order's UUID |
| Body | none |
| 200 | `{ orderId: Uuid; status: "released"; restocked: boolean }` |
| Errors | 400, 401 `internal_unauthorized`, 503 `db_busy` |

One catalog_db transaction:

1. `INSERT INTO stock_reservations (order_id, status, released_at) VALUES ($orderId, 'released', now())
   ON CONFLICT (order_id) DO NOTHING`. If a row was inserted, nothing had been reserved: the tombstone stays, answer
   200 with `restocked: false`.
2. Otherwise `UPDATE stock_reservations SET status = 'released', released_at = now() WHERE order_id = $orderId AND
   status = 'reserved'`.
   - 1 row: lock the reserved products (`SELECT … FROM products WHERE id = ANY($ids) ORDER BY id FOR UPDATE`), add each
     item's `qty` back to `stock`, and answer 200 with `restocked: true`.
   - 0 rows: already released; answer 200 with `restocked: false`.

Archived products are restocked like any other. Release never fails because of a product's status.

```json
{ "orderId": "3f9d2c4e-1b7a-4e8f-9c2d-5a6b7c8d9e0f", "status": "released", "restocked": true }
```

### Changes from the catalog-service skeleton

The skeleton in `services/catalog-service` had draft code that this design replaces. The schema commit (ca4f207) did
part of it; B2's reads slice does the rest:

- `db/schema.ts` (done): the text `id`, `path` array and `colours` jsonb columns became an integer identity,
  `category_id`, `product_colours` and the view ([database.md](database.md)).
- `products.repository.ts` (partly done): the `ilike` search and `likeLiteral` gave way to the `strpos` term match over
  `product_search`; `relevance` sorts by the name match then `id`, `newest` by `id DESC`, and every sort ends in its
  `id` tie-break. Still to do: `min` and `max` arrive in cents (the draft multiplies dollars by 100), and the fixed
  `PAGE_SIZE` becomes the `pageSize` parameter.
- `products.schema.ts` `listProductsQuery` (to do): `types` becomes the repeatable `type`; `min` and `max` become
  integer cents; `page` loses its 1000 cap because pages clamp; `pageSize` and the `reviews` sort are added; `deals`
  becomes `"0" | "1"`.
- `ProductsService.list` stops answering 501, and the skeleton's 501 test goes.

## order-service

Owns `order_db`: cart, wishlist, addresses, orders and their events, returns and their events, guest tracking, admin
order and return management, and stats.

### order-service routes

| Method | Path | Auth | Notes |
|---|---|---|---|
| GET | `/api/orders/cart` | user | |
| POST | `/api/orders/cart/items` | user | adds; not idempotent |
| PUT | `/api/orders/cart/items` | user | sets a quantity; 0 removes |
| POST | `/api/orders/cart/merge` | user | called by the zone proxy |
| POST | `/api/orders/cart/price` | **public** | prices a guest cart; stores nothing |
| GET | `/api/orders/wishlist` | user | |
| PUT | `/api/orders/wishlist/:productId` | user | idempotent |
| DELETE | `/api/orders/wishlist/:productId` | user | idempotent |
| GET | `/api/orders/addresses` | user | |
| PATCH | `/api/orders/addresses/:id` | user | `{ isDefault: true }` only |
| DELETE | `/api/orders/addresses/:id` | user | |
| POST | `/api/orders` | user | places an order; `Idempotency-Key` |
| GET | `/api/orders` | user | my orders |
| GET | `/api/orders/:orderNumber` | user | registered last |
| GET | `/api/orders/returns` | user | |
| GET | `/api/orders/returns/eligible` | user | |
| POST | `/api/orders/returns` | user | |
| POST | `/api/orders/track` | **public** | rate-limited |
| POST | `/api/orders/demo-orders` | user | mounted only when `DEMO_ORDERS_ENABLED=true` |
| GET | `/api/orders/admin/orders` | admin | |
| GET | `/api/orders/admin/orders/:orderNumber` | admin | |
| POST | `/api/orders/admin/orders/:orderNumber/status` | admin | transitions only; cancel releases stock |
| GET | `/api/orders/admin/returns` | admin | |
| POST | `/api/orders/admin/returns/:id/status` | admin | transitions only |
| GET | `/api/orders/admin/stats` | admin | |
| GET | `/readyz` | none; not routed by Caddy | `no-store` ([Health and readiness](#health-and-readiness)) |
| GET | `/healthz`, `/api/orders/healthz` | none | unchanged |

Every `/api/orders/*` route answers `Cache-Control: private, no-store`, the public ones included. `pending` and
`failed` orders are internal: every read (my orders, order detail, admin lists and detail, track, stats, return
eligibility) filters them out.

### Cart

#### Cart line rules

These apply to every endpoint that reads or writes cart lines.

1. **Identity.** A line is identified by `(productId, colour)`; there are no line ids. In `cart_items`, "no colour" is
   `''` (the column is `NOT NULL DEFAULT ''`, so the primary key `(user_id, product_id, colour)` really is unique). The
   API leaves `colour` out instead, and treats a request's absent or `""` colour as `''`.
2. **Limits.** `qty` is 1–10 per line and a cart holds at most 50 lines. The 10 cap is enforced atomically in the
   upsert (`LEAST(10, …)`). The 50-line cap is checked in the same transaction; a two-tab race can end one line over,
   which is accepted.
3. **Product lookup.** order-service prices lines with one catalog batch call
   (`GET {CATALOG_INTERNAL_URL}/api/catalog/products/batch?ids=…`, 3 s timeout) covering every product involved: the
   request's and the cart's. A timeout, connection error or 5xx answers 503 `busy`; order-service never guesses a
   price.
4. **Colour on writes** (`POST /cart/items`, `POST /cart/merge`). For a product with colours, a colour that exactly
   matches one of its names is kept, and a missing or unknown colour becomes its first colour by position, chosen on
   the server (what `addToCart` and `buyAgain` do today). For a product without colours the colour is `''`.
   `PUT /cart/items` addresses a stored line exactly and never rewrites a colour. `POST /cart/price` echoes the guest's
   lines unchanged.
5. **Availability**, per line. The *cart quantity* of a product is the sum of `qty` over all of its lines, because its
   colours share one stock count.

   | `availability` | When | `available` |
   |---|---|---|
   | `unavailable` | the batch didn't return the product (unknown id or draft), or it is `archived`, or the line names a colour the product no longer offers | 0 |
   | `out_of_stock` | stock is 0 | 0 |
   | `low_stock` | stock is 1–5, or the cart quantity exceeds stock | stock |
   | `in_stock` | otherwise | stock |

   A line with no colour on a product that has colours is not unavailable. Writes never create one, but a Phase 1
   guest cookie can hold one (the e2e helper writes `{ "productId": "1", "qty": 1 }`), and so can a product that gains
   colours later.
6. **Blocked lines.** A line is blocked when it is `unavailable` or `out_of_stock`, or `low_stock` with the product's
   cart quantity above `available`. Blocked lines stay in the cart and in `lines`, but are left out of the totals and
   make `canCheckout` false. The UI says "No longer available", "Out of stock" or "Only N left" (`low_stock`).
7. **Totals.** `lineTotalCents = priceCents × qty` on every line with a product, for display.
   `subtotalCents` sums the counted (not blocked) lines, `taxCents = Math.round(subtotalCents * 8 / 100)` and
   `totalCents = subtotalCents + taxCents`. `units` sums `qty` over all lines. `canCheckout` is true when there is at
   least one line and none is blocked.
8. **Order.** Lines come back in `added_at` order, then by product id and colour. Lines added by one request keep the
   request's order.

Request lines share one schema:

```ts
const cartLineInput = z.strictObject({
  productId: z.string().regex(/^[1-9]\d{0,8}$/),
  colour: z.string().trim().max(40).optional(),   // absent or "" = no colour
  qty: z.number().int().min(1).max(10),
});
```

#### GET /api/orders/cart

The signed-in shopper's cart, priced.

| | |
|---|---|
| Auth | `requireUser` |
| 200 | `Cart` |
| Errors | 401, 503 `busy`, 503 `auth_unavailable`, 503 `db_busy` |

Used by the shell's cart count and subtotal (`units`, `subtotalCents`), `/cart` when signed in, `/checkout` (back to
`/cart` when empty), the shipping and payment steps' order summary, and the review page, which renders it, posts its
`totalCents` as `expectedTotalCents`, and disables "Place order" when `canCheckout` is false.

Example (stock values are illustrative; the seeded stock is in [database.md](database.md#the-catalog-seed-migration)):

```json
{
  "lines": [
    {
      "productId": "1", "colour": "Matte black", "qty": 1,
      "product": {
        "id": "1", "name": "Studio Over-Ear Monitor, matte black", "brand": "Aurelis Audio",
        "priceCents": 24800, "compareAtCents": 29900, "status": "active",
        "colours": [
          { "name": "Matte black", "hex": "#171717" },
          { "name": "Sand", "hex": "#c9c5bd" },
          { "name": "Slate", "hex": "#5c6470" }
        ]
      },
      "lineTotalCents": 24800, "availability": "in_stock", "available": 40
    },
    {
      "productId": "15", "qty": 2,
      "product": {
        "id": "15", "name": "Braided USB-C Cable, 2 m", "brand": "Lumen",
        "priceCents": 1800, "compareAtCents": null, "status": "active", "colours": []
      },
      "lineTotalCents": 3600, "availability": "low_stock", "available": 3
    }
  ],
  "units": 3,
  "subtotalCents": 28400,
  "taxCents": 2272,
  "totalCents": 30672,
  "currency": "USD",
  "canCheckout": true
}
```

#### POST /api/orders/cart/items

Adds one or more lines. `addToCart` sends one line; `buyAgain` sends a delivered order's items.

| | |
|---|---|
| Auth | `requireUser` |
| Body | `{ lines: cartLineInput[] }`, 1–50 lines |
| 200 | `AddItemsResponse` |
| Errors | 400, 401, 403 `bad_origin`, 409 `line_max_qty`, 409 `cart_full`, 409 `unavailable` (single-line requests only), 503 `busy`, 503 `db_busy` |

```ts
const addItemsBody = z.strictObject({ lines: z.array(cartLineInput).min(1).max(50) });

type AddItemsResponse = {
  cart: Cart;
  // inserted or increased; qty = the line's new quantity
  added: { productId: ProductId; colour?: string; qty: number }[];
  capped: { productId: ProductId; colour?: string; qty: number }[];   // the 10 cap cut the request short; qty = 10
  // not added; qty as requested
  dropped: { productId: ProductId; colour?: string; qty: number; reason: "unavailable" | "cart_full" }[];
};
```

1. Normalise colours (rule 4), then combine repeated `(productId, colour)` pairs in the request (sum, capped at 10).
2. Drop lines whose product isn't `active` (`reason: "unavailable"`).
3. In one transaction, in request order:
   `INSERT INTO cart_items (user_id, product_id, colour, qty, added_at) VALUES (…)
   ON CONFLICT (user_id, product_id, colour) DO UPDATE SET qty = LEAST(10, cart_items.qty + EXCLUDED.qty)`.
   A line that would be new while the cart already has 50 lines isn't inserted (`reason: "cart_full"`).
4. Stock isn't checked here. The cart flags it, and place order enforces it.

A **single-line** request (`lines.length === 1`) answers errors instead of reporting in `capped` or `dropped`, and
changes nothing when it does:

- 409 `line_max_qty` when the line is already at 10
- 409 `cart_full` when the line would be new and the cart has 50 lines
- 409 `unavailable` when the product isn't active

A single line that only partly fits (8 in the cart, 5 added) answers 200, with the line in both `added` and `capped`.
Multi-line requests never answer these 409s.

Example, adding to the cart shown under `GET /cart` (the returned cart's `lines` are abbreviated):

```http
POST /api/orders/cart/items
Content-Type: application/json

{ "lines": [{ "productId": "1", "colour": "Sand", "qty": 1 }] }
```

```json
{
  "cart": {
    "lines": ["…"],
    "units": 4, "subtotalCents": 53200, "taxCents": 4256, "totalCents": 57456, "currency": "USD", "canCheckout": true
  },
  "added": [{ "productId": "1", "colour": "Sand", "qty": 1 }],
  "capped": [],
  "dropped": []
}
```

#### PUT /api/orders/cart/items

Sets the quantity of a line: the cart page's stepper and Remove button.

| | |
|---|---|
| Auth | `requireUser` |
| Body | `{ productId, colour?, qty }`, `qty` 0–10 |
| 200 | `{ cart: Cart }` |
| Errors | 400, 401, 403 `bad_origin`, 503 `busy`, 503 `db_busy` |

```ts
const setItemBody = z.strictObject({
  productId: z.string().regex(/^[1-9]\d{0,8}$/),
  colour: z.string().trim().max(40).optional(),
  qty: z.number().int().min(0).max(10),
});
```

- `qty` 0 deletes the line; 1–10 sets it:
  `UPDATE cart_items SET qty = $qty WHERE user_id = $me AND product_id = $p AND colour = $c`.
- PUT never creates a line. If no line matches (removed in another tab), nothing changes and the answer is still 200
  with the current cart. Idempotent.
- The write needs no catalog call, but the response's cart does. If the catalog fails after the write committed, the
  answer is 503 `busy`; a retry is safe.
- Callers: `updateCartLine` (the stepper and Remove), and `saveForLater`, which sends `qty: 0` after the wishlist save.

Example, removing the cable from the cart shown under `GET /cart` (the returned cart's `lines` are abbreviated):

```http
PUT /api/orders/cart/items
Content-Type: application/json

{ "productId": "15", "qty": 0 }
```

```json
{
  "cart": {
    "lines": ["…"],
    "units": 1, "subtotalCents": 24800, "taxCents": 1984, "totalCents": 26784, "currency": "USD", "canCheckout": true
  }
}
```

#### POST /api/orders/cart/merge

Merges a signed-in shopper's guest `cart` cookie into their account cart. web-kit's zone proxy calls it.

| | |
|---|---|
| Auth | `requireUser` |
| Body | `{ lines: cartLineInput[] }`, 0–50 lines: the cookie's lines after web-kit's shape check |
| 200 | `{ cart: Cart; dropped: { productId; colour?; qty; reason: "unavailable" \| "cart_full" }[] }` |
| Errors | 400, 401, 403 `bad_origin`, 503 `busy`, 503 `db_busy`, 503 `auth_unavailable` |

- Colours are normalised (rule 4) and repeated pairs combined (sum, capped at 10), as in `POST /cart/items`.
- **The max rule.** For a line the account already has: `qty = min(10, max(account qty, guest qty))`. A guest-only line
  is appended while the cart has fewer than 50 lines. Account lines keep their order; appended lines follow in request
  order.
- Lines whose product isn't active are dropped (`unavailable`), and so are lines with no room (`cart_full`).
- **Idempotent:** repeating the same request (two tabs, retries, prefetches) changes nothing.
- Upsert: `ON CONFLICT (user_id, product_id, colour) DO UPDATE SET qty = LEAST(10, GREATEST(cart_items.qty,
  EXCLUDED.qty))`.
- The proxy's side ([integration.md](integration.md)): 2 s timeout. On 2xx it strips `cart` from the forwarded `Cookie`
  header and deletes the cookie (`path=/`). On 401, a timeout or 5xx it keeps the cookie and the next request retries.
  web-kit's shape check guarantees a valid body, so a 400 can only come from a web-kit bug, and retrying it won't help.

Example, merging a guest cookie into the cart shown under `GET /cart` (product 1 in Matte black × 1, product 15 × 2).
The cable keeps the larger quantity (2), the yoga mat is appended, and the unknown id is dropped:

```http
POST /api/orders/cart/merge
Content-Type: application/json

{
  "lines": [
    { "productId": "15", "qty": 1 },
    { "productId": "44", "colour": "Sand", "qty": 1 },
    { "productId": "999", "qty": 1 }
  ]
}
```

```json
{
  "cart": {
    "lines": ["…"],
    "units": 4, "subtotalCents": 32600, "taxCents": 2608, "totalCents": 35208, "currency": "USD", "canCheckout": true
  },
  "dropped": [{ "productId": "999", "qty": 1, "reason": "unavailable" }]
}
```

#### POST /api/orders/cart/price

Prices a guest cart. Public, and stores nothing.

| | |
|---|---|
| Auth | none (any session is ignored) |
| Body | `{ lines: cartLineInput[] }`, 0–50 lines: the `cart` cookie's lines after web-kit's shape check |
| 200 | `Cart` (the `GET /cart` shape) |
| Errors | 400, 403 `bad_origin`, 503 `busy` |

- Lines come back in request order, with `productId`, `colour` and `qty` exactly as sent, so the zone can address the
  cookie line they came from. Colours are never normalised.
- An unknown or draft product comes back with `product: null` and `unavailable`. The other cart line rules apply as in
  `GET /cart`.
- Used for the guest `/cart` page and the guest shell count. It replaces the earlier idea of a checkout quote endpoint:
  signed-in pages use `GET /cart`.

Example, a guest cookie with a line on an unknown product (stock values are illustrative). The blocked line stays in
`lines` but not in the totals, and `canCheckout` is false:

```http
POST /api/orders/cart/price
Content-Type: application/json

{ "lines": [{ "productId": "2", "colour": "Sand", "qty": 2 }, { "productId": "999", "qty": 1 }] }
```

```json
{
  "lines": [
    {
      "productId": "2", "colour": "Sand", "qty": 2,
      "product": {
        "id": "2", "name": "Everyday Wireless Earbuds, 2nd gen", "brand": "Aurelis Audio",
        "priceCents": 8900, "compareAtCents": null, "status": "active",
        "colours": [{ "name": "Matte black", "hex": "#171717" }, { "name": "Sand", "hex": "#c9c5bd" }]
      },
      "lineTotalCents": 17800, "availability": "in_stock", "available": 60
    },
    {
      "productId": "999", "qty": 1, "product": null,
      "lineTotalCents": 0, "availability": "unavailable", "available": 0
    }
  ],
  "units": 3,
  "subtotalCents": 17800,
  "taxCents": 1424,
  "totalCents": 19224,
  "currency": "USD",
  "canCheckout": false
}
```

### Wishlist

The wishlist needs an account (as does "Save for later"). The guest `wishlist` cookie from Phase 1 is ignored and
expires.

#### GET /api/orders/wishlist

| | |
|---|---|
| Auth | `requireUser` |
| 200 | `{ items: { productId: ProductId; addedAt: IsoTimestamp }[]; total: number }` |
| Errors | 401, 503 |

- Oldest first (`added_at`, then product id), as saved; at most 100. No catalog call.
- The shell's count, the product page's saved state and the account overview tile use `total` and the ids. Both
  zones' `toggleWishlist` actions read the ids to choose between `PUT` and `DELETE`. The wishlist page loads the
  product cards with `GET /api/catalog/products/batch` and hides ids the batch reports as missing.

```json
{
  "items": [
    { "productId": "2", "addedAt": "2026-10-15T18:02:11.000Z" },
    { "productId": "44", "addedAt": "2026-10-16T07:45:00.000Z" }
  ],
  "total": 2
}
```

#### PUT /api/orders/wishlist/:productId

Saves a product. Idempotent.

| | |
|---|---|
| Auth | `requireUser` |
| Params | `productId` |
| 200 | `{ productId: ProductId; saved: true; total: number }` |
| Errors | 401, 403 `bad_origin`, 404 (malformed id), 409 `wishlist_full`, 409 `unavailable`, 503 `busy`, 503 `db_busy` |

- Already saved: 200, no change and no catalog call.
- Otherwise the product must be `active` according to the catalog batch (409 `unavailable` if not), and the wishlist
  must hold fewer than 100 items (409 `wishlist_full`).
- `INSERT INTO wishlist_items (user_id, product_id, added_at) VALUES ($me, $p, now()) ON CONFLICT DO NOTHING`.
- No body. Callers: both zones' `toggleWishlist` and the cart's `saveForLater`.

Example, saving product 11 to the wishlist shown under `GET /wishlist`:

```http
PUT /api/orders/wishlist/11
Origin: http://localhost:3000
```

```json
{ "productId": "11", "saved": true, "total": 3 }
```

At 100 saved items:

```json
{
  "error": {
    "code": "wishlist_full",
    "message": "Your wishlist is full. Remove something to make room for this.",
    "maxItems": 100
  }
}
```

#### DELETE /api/orders/wishlist/:productId

Removes a product. Idempotent: removing one that isn't saved also answers 200. No catalog call.

| | |
|---|---|
| Auth | `requireUser` |
| Params | `productId` |
| 200 | `{ productId: ProductId; saved: false; total: number }` |
| Errors | 401, 403 `bad_origin`, 404 (malformed id), 503 |

Removing product 11 again:

```json
{ "productId": "11", "saved": false, "total": 2 }
```

### Addresses

Only place order writes addresses: there is no add form and no `POST /addresses`. The promote step upserts the ship-to
address ([saga step 5](#the-place-order-saga)) on `UNIQUE (user_id, lower(name), lower(line1), lower(postcode))`,
updating `city`, `phone` and `last_used_at`. A new address becomes the default when the user has no default, so a
user's first address is their default. `/checkout/shipping` pre-fills from the checkout cookie, else the default
address, else the most recent one ([integration.md](integration.md)).

#### GET /api/orders/addresses

| | |
|---|---|
| Auth | `requireUser` |
| 200 | `{ items: Address[] }`: the default first, then `last_used_at DESC`, then id |
| Errors | 401, 503 |

Callers: `/account/addresses`, and `/checkout/shipping`, which pre-fills from `items[0]` when the checkout cookie has
no address.

```json
{
  "items": [
    {
      "id": "8a1f0c2e-3d4b-4c5a-9e6f-7a8b9c0d1e2f", "name": "Priya Nair", "line1": "41 Residency Rd",
      "city": "Bengaluru", "postcode": "560025", "phone": "+91 98450 01234",
      "isDefault": true, "lastUsedAt": "2026-10-17T09:30:00.000Z"
    }
  ]
}
```

#### PATCH /api/orders/addresses/:id

Makes an address the default. The body accepts nothing else.

| | |
|---|---|
| Auth | `requireUser` |
| Params | `id`: the address's UUID (malformed → 404) |
| Body | `z.strictObject({ isDefault: z.literal(true) })` |
| 200 | `Address` |
| Errors | 400, 401, 403 `bad_origin`, 404, 409 `conflict` (two set-defaults racing on the one-default index), 503 |

One transaction, with the owner predicate on both statements. The old default is cleared first, because a partial
unique index allows one default per user:

```sql
UPDATE addresses SET is_default = false WHERE user_id = $me AND is_default AND id <> $id;
UPDATE addresses SET is_default = true WHERE id = $id AND user_id = $me RETURNING *;   -- 0 rows: ROLLBACK, 404
```

```http
PATCH /api/orders/addresses/2c7d9e1f-5a3b-4c6d-8e9f-0a1b2c3d4e5f
Content-Type: application/json

{ "isDefault": true }
```

```json
{
  "id": "2c7d9e1f-5a3b-4c6d-8e9f-0a1b2c3d4e5f", "name": "Priya Nair", "line1": "12 Lake View Rd",
  "city": "Mysuru", "postcode": "570001", "phone": "+91 98450 01234",
  "isDefault": true, "lastUsedAt": "2026-10-12T16:20:00.000Z"
}
```

#### DELETE /api/orders/addresses/:id

| | |
|---|---|
| Auth | `requireUser` |
| Params | `id`: the address's UUID (malformed → 404) |
| 204 | no body |
| Errors | 401, 403 `bad_origin`, 404, 503 |

`DELETE FROM addresses WHERE id = $id AND user_id = $me`; 0 rows answer 404. Deleting the default leaves the user
without one until they pick another, or until a placement saves a new address. There is no body, so the request sends
no `Content-Type`; the answer is `204 No Content`.

```http
DELETE /api/orders/addresses/2c7d9e1f-5a3b-4c6d-8e9f-0a1b2c3d4e5f
Origin: http://localhost:3000
```

```http
HTTP/1.1 204 No Content
Cache-Control: private, no-store
```

### Orders

#### POST /api/orders

Places an order for the signed-in shopper from their server-side cart. The zone never sends lines; order-service reads
the cart itself.

| | |
|---|---|
| Auth | `requireUser` |
| Headers | `Idempotency-Key: <checkoutId>` (a UUID, required) |
| Body | `placeOrderBody` below |
| 201 | `Order`: this request placed it |
| 200 | `Order`: a replay; the key already belongs to a placed order |
| Errors | 400 `validation_failed`, 401, 403 `bad_origin`, 409 `unavailable`, 409 `price_changed`, 409 `out_of_stock`, 503 `busy`, 503 `db_busy`, 503 `auth_unavailable` |

```ts
const addressInput = z.strictObject({
  name: z.string().trim().min(1).max(80),
  line1: z.string().trim().min(1).max(120),
  city: z.string().trim().min(1).max(60),
  postcode: z.string().trim().min(1).max(12),
  phone: z.string().trim().min(1).max(24),
});

const placeOrderBody = z.strictObject({
  address: addressInput,
  payment: z.discriminatedUnion("method", [
    z.strictObject({ method: z.literal("card"), last4: z.string().regex(/^\d{4}$/).optional() }),
    z.strictObject({ method: z.literal("upi") }),
    z.strictObject({ method: z.literal("netbanking") }),
  ]),
  expectedTotalCents: z.number().int().min(0),   // the total the review page showed
});
```

- `Idempotency-Key` is the `checkoutId` that `savePayment` puts in the checkout cookie (`crypto.randomUUID()`). A
  missing or non-UUID key answers 400 `validation_failed` with the issue
  `{ "location": "headers", "path": "idempotency-key" }`, checked before the body.
- Payments are simulated: nothing is charged, and only the method and a card's last four digits are stored.

##### The place-order saga

order-service is the only coordinator, and the order row is the source of truth. Stock is reserved at checkout through
the [internal reservation API](#internal-reservation-api). No order_db transaction stays open across a catalog call.
[database.md](database.md#placing-an-order) has what each step writes, with the same step numbers; its statements
(which also set `updated_at`) are the exact ones.

```mermaid
sequenceDiagram
    autonumber
    participant Z as checkout zone (placeOrder)
    participant O as order-service
    participant D as order_db
    participant C as catalog-service
    Z->>O: POST /api/orders + Idempotency-Key
    O->>D: SELECT order by (user_id, idempotency_key)
    alt placed order found
        O-->>Z: 200 Order (replay)
    else pending order found
        Note over O: resume at the reserve step
    else nothing found
        O->>D: SELECT cart_items
        O->>C: GET /api/catalog/products/batch
        O->>D: INSERT order (pending) + items
    end
    O->>C: PUT /internal/stock/reservations/:orderId
    alt 2xx
        O->>D: processing + event, delete ordered cart lines, upsert address
        O-->>Z: 201 Order
    else 409
        O->>D: failed, key NULL, stock_release_pending
        O->>C: POST /internal/stock/reservations/:orderId/release
        O-->>Z: 409 out_of_stock | price_changed | unavailable
    else timeout or 5xx
        O-->>Z: 503 busy (the order stays pending)
    end
```

1. **Look up the key.** `SELECT … FROM orders WHERE user_id = $me AND idempotency_key = $key`.
   - Status `processing`, `in-transit`, `delivered` or `cancelled`: answer **200** with that order. The body is
     ignored.
   - Status `pending`: resume at step 4 with the stored order. No re-pricing and no `expectedTotalCents` check.
   - Nothing found: continue. Failed attempts have `idempotency_key = NULL`, so they never match, and the same
     `checkoutId` works again once the shopper fixes the cart.
2. **Price the cart.** Read the caller's `cart_items` in line order and price them with the catalog batch call, using
   the [cart line rules](#cart-line-rules).
   - Empty cart: 409 `unavailable` with `lines: []` ("Your cart is empty."). Nothing written.
   - Batch timeout, connection error or 5xx: 503 `busy`. Nothing written.
   - Any blocked line: 409 `unavailable` with
     `lines: { productId, colour?, availability, available }[]` for the blocked lines. Nothing written.
   - Compute `subtotalCents`, `taxCents = Math.round(subtotalCents * 8 / 100)`, `deliveryCents = 0` and `totalCents`.
     If `totalCents` differs from `expectedTotalCents`: 409 `price_changed` with `totalCents`. Nothing written.
3. **Insert the pending order** in one order_db transaction:
   - `orders`: `id = gen_random_uuid()`, `order_number = nextval('order_number_seq')`, `user_id` and `email` from the
     session, `status = 'pending'`, the idempotency key, the money columns, the ship-to snapshot (name, line1, city,
     postcode, phone), `payment_method`, `payment_last4`, `placed_at = now()`,
     `estimated_delivery = (now() AT TIME ZONE 'UTC')::date + 5`, `stock_release_pending = false`.
   - `order_items`: one row per cart line, in line order: product id, the product's name, the colour, `qty` and
     `unit_price_cents`.
   - No event yet: `pending` is internal.
   - A 23505 on `(user_id, idempotency_key)` means a concurrent request with the same key got there first. Re-read by
     key and carry on as in step 1. It is never a 409 to the client.
4. **Reserve stock.** `PUT {CATALOG_INTERNAL_URL}/internal/stock/reservations/{orders.id}` with `X-Internal-Token`,
   `lines` built from the order's items (`productId`, `qty`, `unitPriceCents`), and a 5 s timeout.
   - 2xx: go to step 5.
   - 409 `out_of_stock`, `price_changed` or `unavailable`: go to step 6.
   - 409 `reservation_released`: the attempt was already failed and released (the reconciler beat a very late call).
     Go to step 6, but answer 503 `busy`; a retry starts a fresh attempt.
   - A timeout, connection error, 5xx, 401 `internal_unauthorized` or any other status: go to step 7.
5. **Promote** in one order_db transaction, then answer **201** with the order:

   ```sql
   BEGIN;
   UPDATE orders SET status = 'processing', updated_at = now()
    WHERE id = $id AND status = 'pending';                                   -- 0 rows: see below
   INSERT INTO order_events (order_id, status, actor, actor_id, note, at)
   VALUES ($id, 'processing', 'user', $me, NULL, now());
   -- the ordered lines leave the cart, whatever their quantity is now ('' is "no colour" in both tables)
   DELETE FROM cart_items c USING order_items i
    WHERE i.order_id = $id AND c.user_id = $me
      AND c.product_id = i.product_id AND c.colour = i.colour;
   SAVEPOINT ship_to;
   INSERT INTO addresses (id, user_id, name, line1, city, postcode, phone, is_default, last_used_at)
   VALUES (gen_random_uuid(), $me, $name, $line1, $city, $postcode, $phone,
           NOT EXISTS (SELECT 1 FROM addresses WHERE user_id = $me AND is_default), now())
   ON CONFLICT (user_id, lower(name), lower(line1), lower(postcode))
   DO UPDATE SET city = EXCLUDED.city, phone = EXCLUDED.phone, last_used_at = now();
   -- on any error since the savepoint: ROLLBACK TO SAVEPOINT ship_to, log a warning, carry on
   COMMIT;
   ```

   The address book never fails a placement: an error in the upsert (for example two first orders racing for the
   one-default index) only costs the address. If the UPDATE matched 0 rows, roll back and re-read the order:
   `processing` (a concurrent resume won) answers 200 with it; `failed` (the reconciler expired it meanwhile, and its
   release returns the stock) answers 503 `busy`.
6. **Fail and release** (the catalog said no):
   1. `UPDATE orders SET status = 'failed', idempotency_key = NULL, stock_release_pending = true WHERE id = $id AND
      status = 'pending'`, plus a `failed` event (actor `system`, the catalog's code as the note).
   2. Call release. Nothing was reserved by this attempt, but the release leaves a tombstone, so a concurrent resume's
      late reserve is refused (or restocked, if it already committed). On 2xx set `stock_release_pending = false`; on
      failure leave it for the reconciler.
   3. Answer 409 with the catalog's code and details: `out_of_stock` with `lines: { productId, available }[]`,
      `price_changed` with `lines: { productId, priceCents }[]`, or `unavailable` with `lines: { productId }[]`.
7. **Leave it pending** (the catalog couldn't answer): answer 503 `busy` with `Retry-After: 5`. The order stays
   `pending` and invisible. A retry with the same key resumes at step 4, where the reserve is idempotent; if nobody
   retries, the reconciler fails it after 5 minutes and releases whatever was reserved.

Logs: an info line when an order is placed (`orderNumber`, user id, `totalCents`), a warn line when one fails (order id,
code) or is left pending (order id, reason). Never the address or an unmasked email.

How the checkout zone's `placeOrder` maps the answers ([integration.md](integration.md)):

| Answer | `placeOrder` |
|---|---|
| 201 or 200 | `clearCheckout()`, then redirect to `/order/<orderNumber>` |
| 409 `out_of_stock` | redirect to `/checkout/review?error=stock` |
| 409 `unavailable` | `/checkout/review?error=unavailable` |
| 409 `price_changed` | `/checkout/review?error=price` |
| any 503, or a timeout | `/checkout/review?error=busy` |
| 401 | sign in again (`requireUser` redirect) |

Example:

```http
POST /api/orders
Content-Type: application/json
Origin: http://localhost:3000
Idempotency-Key: 6f1c2b0e-8a43-4c1e-9d27-2f5b8c0d4a11

{
  "address": {
    "name": "Priya Nair", "line1": "41 Residency Rd", "city": "Bengaluru",
    "postcode": "560025", "phone": "+91 98450 01234"
  },
  "payment": { "method": "card", "last4": "4242" },
  "expectedTotalCents": 28728
}
```

```json
{
  "orderNumber": "1002",
  "status": "processing",
  "email": "priya@example.com",
  "placedAt": "2026-10-17T09:30:00.000Z",
  "estimatedDelivery": "2026-10-22",
  "shippedAt": null,
  "deliveredAt": null,
  "cancelledAt": null,
  "items": [
    {
      "id": "0b6c5d4e-3f2a-4b1c-8d9e-0f1a2b3c4d5e", "productId": "1", "name": "Studio Over-Ear Monitor, matte black",
      "colour": "Matte black", "qty": 1, "unitPriceCents": 24800, "lineTotalCents": 24800
    },
    {
      "id": "7e8f9a0b-1c2d-4e3f-9a4b-5c6d7e8f9a0b", "productId": "15", "name": "Braided USB-C Cable, 2 m",
      "qty": 1, "unitPriceCents": 1800, "lineTotalCents": 1800
    }
  ],
  "subtotalCents": 26600,
  "taxCents": 2128,
  "deliveryCents": 0,
  "totalCents": 28728,
  "currency": "USD",
  "shipTo": {
    "name": "Priya Nair", "line1": "41 Residency Rd", "city": "Bengaluru",
    "postcode": "560025", "phone": "+91 98450 01234"
  },
  "payment": { "method": "card", "last4": "4242" }
}
```

A stock shortfall at the reserve step:

```json
{
  "error": {
    "code": "out_of_stock",
    "message": "Some items don't have enough stock.",
    "lines": [{ "productId": "15", "available": 0 }]
  }
}
```

##### Reconciler

order-service runs it in-process: once at startup, then every 60 s (`setInterval(…).unref()`). A run that is still
going makes the next tick skip, and the timer is cleared on shutdown. It never crashes the process: errors are logged
and the next run tries again.

Each run:

1. **Expire stale attempts**, in one transaction:
   `UPDATE orders SET status = 'failed', idempotency_key = NULL, stock_release_pending = true WHERE status = 'pending'
   AND placed_at < now() - interval '5 minutes' RETURNING id`, plus a `failed` event per order (actor `system`, note
   `expired`).
2. **Retry releases:** `SELECT id FROM orders WHERE stock_release_pending ORDER BY placed_at LIMIT 50`. For each, call
   release; on 2xx `UPDATE orders SET stock_release_pending = false WHERE id = $1`; on anything else log a warning and
   leave it for the next run. This covers failed attempts and admin cancels alike.

- Running twice at once is safe (during a deploy two containers can overlap briefly): every UPDATE is conditional and
  release is idempotent.
- A live request never takes 5 minutes (its catalog calls give up after 3 s and 5 s), so the reconciler only fails
  attempts that nobody is resuming.
- One info line per run that changed something: `{ expired, released }`.

#### GET /api/orders

The signed-in shopper's orders, newest first.

| | |
|---|---|
| Auth | `requireUser` |
| Query | `page`, `pageSize` (1–48, default 12) |
| 200 | `Page<Order>` |
| Errors | 400, 401, 503 |

- `WHERE user_id = $me AND status IN ('processing', 'in-transit', 'delivered', 'cancelled')
  ORDER BY placed_at DESC, order_number DESC`.
- `/account/orders` asks for `pageSize=48`; the account overview uses `pageSize=1` for its `total` and most recent
  order.

```http
GET /api/orders?pageSize=1
```

```json
{
  "items": ["… one Order, the shape in the POST /api/orders example"],
  "total": 3,
  "page": 1,
  "pageCount": 3
}
```

#### GET /api/orders/:orderNumber

One of the caller's orders: the confirmation page `/order/<orderNumber>` and `/account/orders/<orderNumber>`.

| | |
|---|---|
| Auth | `requireUser` |
| Params | `orderNumber`: `^[1-9]\d{0,8}$` |
| 200 | `Order` |
| Errors | 401, 404 (someone else's, pending, failed, unknown or malformed), 503 |

`WHERE order_number = $n AND user_id = $me AND status NOT IN ('pending', 'failed')`. Registered after every literal
route (`/cart`, `/wishlist`, `/addresses`, `/returns`, `/track`, `/demo-orders`). There is no customer cancel: only an
admin cancels.

- The body is the `Order` shape in the `POST /api/orders` example.
- Callers: the confirmation page, the account order page (and its `generateMetadata`, deduplicated by `cache()`), and
  `buyAgain`, which reads the order's items before sending them to `POST /cart/items`.

```http
GET /api/orders/1002
```

Another shopper's order, a `pending` or `failed` one, and an unknown number all get the same answer:

```json
{ "error": { "code": "not_found", "message": "Not found." } }
```

### Returns

Eligibility, the same in `GET /returns/eligible` and `POST /returns`:

- The item is on one of the caller's orders.
- The order is `delivered` and `delivered_at > now() - interval '30 days'`: the window counts from `delivered_at`.
  Processing, in-transit and cancelled orders are never eligible.
- The item has no return whose status isn't `rejected` (the unique index `returns_one_open_per_item` on
  `returns (order_item_id) WHERE status <> 'rejected'`). A rejection frees the item again; a refunded item can't be
  returned twice.
- One return covers one order item at its full quantity.
- `refundCents = unit_price_cents × qty + Math.round(unit_price_cents × qty × 8 / 100)`: the line plus its tax.
- Returns never restock automatically. The admin applies a stock delta if the item can be sold again.

#### GET /api/orders/returns

| | |
|---|---|
| Auth | `requireUser` |
| Query | `page`, `pageSize` (1–48, default 12) |
| 200 | `Page<Return>`, newest first (`requested_at DESC, return_number DESC`) |
| Errors | 400, 401, 503 |

`/account/returns` lists them with their status labels (Requested, Approved, Received, Refunded, Rejected). web-kit
asks for `pageSize=48`; its `?started=R1001` notice is confirmed against these.

```http
GET /api/orders/returns?pageSize=48
```

```json
{
  "items": ["… one Return, the shape in the POST /api/orders/returns example"],
  "total": 1,
  "page": 1,
  "pageCount": 1
}
```

#### GET /api/orders/returns/eligible

| | |
|---|---|
| Auth | `requireUser` |
| 200 | `{ items: EligibleItem[]; units: number }` |
| Errors | 401, 503 |

```ts
type EligibleItem = {
  orderNumber: OrderNumber;
  orderItemId: Uuid;
  productId: ProductId;
  name: string;
  colour?: string;
  qty: number;
  unitPriceCents: Cents;
  refundCents: Cents;            // what a return would refund
  currency: "USD";
  deliveredAt: IsoTimestamp;
  returnBy: IsoTimestamp;        // deliveredAt + 30 days
};
```

- Sorted by `delivered_at DESC`, then `order_number DESC`, then the order's item order.
- `units` sums `qty` over `items`: the account overview's "Eligible to return" tile.
- The return form's value is `<orderNumber>:<orderItemId>`.
- Callers: the account overview (`units`), `/account/returns` ("Eligible for return") and `/account/returns/new`
  (the form's options).

```json
{
  "items": [
    {
      "orderNumber": "1002", "orderItemId": "0b6c5d4e-3f2a-4b1c-8d9e-0f1a2b3c4d5e", "productId": "1",
      "name": "Studio Over-Ear Monitor, matte black", "colour": "Matte black", "qty": 1,
      "unitPriceCents": 24800, "refundCents": 26784, "currency": "USD",
      "deliveredAt": "2026-10-20T15:10:00.000Z", "returnBy": "2026-11-19T15:10:00.000Z"
    }
  ],
  "units": 1
}
```

#### POST /api/orders/returns

Starts a return for one order item.

| | |
|---|---|
| Auth | `requireUser` |
| Body | `startReturnBody` below |
| 201 | `Return` |
| Errors | 400, 401, 403 `bad_origin`, 404, 409 `already_returned`, 409 `not_eligible`, 503 |

```ts
const startReturnBody = z.strictObject({
  orderNumber: z.string().regex(/^[1-9]\d{0,8}$/),
  orderItemId: z.uuid(),
  reason: z.enum(["changed_mind", "damaged", "not_as_described", "wrong_item", "doesnt_fit"]),
  refundMethod: z.enum(["original", "credit"]),
});
```

The eligibility checks run inside the INSERT, so there is no read-then-insert race. One transaction:

```sql
INSERT INTO returns (id, return_number, order_id, order_item_id, user_id, qty, reason, refund_method, refund_cents,
                     status, requested_at)
SELECT gen_random_uuid(), nextval('return_number_seq'), o.id, i.id, o.user_id, i.qty, $reason, $refundMethod,
       i.unit_price_cents * i.qty + round(i.unit_price_cents * i.qty * 8 / 100.0)::int, 'requested', now()
FROM order_items i
JOIN orders o ON o.id = i.order_id AND o.user_id = $me
WHERE i.id = $orderItemId AND o.order_number = $orderNumber
  AND o.status = 'delivered' AND o.delivered_at > now() - interval '30 days'
RETURNING *;
-- then the return_events row: status 'requested', actor 'user', actor_id $me
```

- A 23505 on `returns_one_open_per_item` answers 409 `already_returned`.
- 0 rows: look the item up the same way without the status and window conditions (and excluding `pending` and
  `failed` orders). No row answers 404; a row answers 409 `not_eligible` with `reason: "not_delivered"` or
  `"window_closed"`.
- Return numbers come from `return_number_seq` (starts at 1001) and are shown as `"R" + n`. They can have gaps.

```http
POST /api/orders/returns
Content-Type: application/json

{
  "orderNumber": "1002",
  "orderItemId": "0b6c5d4e-3f2a-4b1c-8d9e-0f1a2b3c4d5e",
  "reason": "damaged",
  "refundMethod": "original"
}
```

```json
{
  "id": "5d1e2f3a-4b5c-4d6e-8f7a-9b0c1d2e3f4a", "returnNumber": "R1001", "orderNumber": "1002",
  "orderItemId": "0b6c5d4e-3f2a-4b1c-8d9e-0f1a2b3c4d5e", "productId": "1",
  "name": "Studio Over-Ear Monitor, matte black", "colour": "Matte black", "qty": 1,
  "reason": "damaged", "refundMethod": "original", "refundCents": 26784, "currency": "USD",
  "status": "requested", "requestedAt": "2026-10-21T10:00:00.000Z",
  "approvedAt": null, "rejectedAt": null, "receivedAt": null, "refundedAt": null
}
```

### Guest tracking

#### POST /api/orders/track

The public `/track` page: an order number plus the email it was placed with, no sign-in.

| | |
|---|---|
| Auth | none |
| Body | `trackBody` below |
| 200 | `TrackResult` |
| Errors | 400, 403 `bad_origin`, 404 `not_found`, 429 `rate_limited`, 503 |

```ts
const trackBody = z.strictObject({
  orderNumber: z.string().trim()
    .transform((value) => value.replace(/^#/, ""))           // "#1002" works, as today
    .pipe(z.string().regex(/^[1-9]\d{0,8}$/)),
  email: z.string().trim().min(1).max(254),
});

type TrackResult = {
  orderNumber: OrderNumber;
  status: OrderStatus;
  placedAt: IsoTimestamp;
  estimatedDelivery: IsoDate;
  shippedAt: IsoTimestamp | null;
  deliveredAt: IsoTimestamp | null;
  cancelledAt: IsoTimestamp | null;
  items: { name: string }[];      // item names only, in the order's item order
};
```

- One query: `WHERE order_number = $n AND lower(email) = lower($email) AND status NOT IN ('pending', 'failed')`. A wrong
  number and a wrong email answer the **identical** 404:
  `{ "error": { "code": "not_found", "message": "We couldn't find an order with that number and email." } }`.
- The answer carries only the status, the dates and the item names: no quantities, address, phone, email, prices or
  payment.
- **Limits**, both in service-kit's capped limiter, both 15-minute windows that start at the first hit:
  - per IP (`req.ip`, which needs `trust proxy`): 10 requests, every request counted, before validation;
  - per order number (normalised, so `#1002` and `1002` share a counter): 5 failed attempts (404s). After that, every
    request for that number gets 429 until the window ends, even with the right email. A success doesn't reset it.
  - A 429 sends `Retry-After` and `retryAfterSeconds`.
- The submitted email is never logged, not even masked. A miss is logged with the order number only.
- The zone shows "found" for a 200 and "missing" for a 404 or 400.

```http
POST /api/orders/track
Content-Type: application/json

{ "orderNumber": "#1002", "email": "Priya@Example.com" }
```

```json
{
  "orderNumber": "1002", "status": "in-transit",
  "placedAt": "2026-10-17T09:30:00.000Z", "estimatedDelivery": "2026-10-22",
  "shippedAt": "2026-10-18T08:00:00.000Z", "deliveredAt": null, "cancelledAt": null,
  "items": [{ "name": "Studio Over-Ear Monitor, matte black" }, { "name": "Braided USB-C Cable, 2 m" }]
}
```

### Demo orders

#### POST /api/orders/demo-orders

Dev and CI only. Gives the caller a realistic order history (the Phase 1 seed orders are gone).

| | |
|---|---|
| Auth | `requireUser` |
| Mounted | only when `DEMO_ORDERS_ENABLED=true` (dev and CI); otherwise the route doesn't exist: a signed-in caller gets the plain 404 `not_found` (a signed-out one gets the user router's 401 first) |
| Body | none, or `{}` |
| 201 | `{ orders: { orderNumber: OrderNumber; status: "delivered" \| "in-transit" }[] }` |
| Errors | 401, 403 `bad_origin`, 409 `unavailable`, 503 `busy`, 503 |

Each call creates two new orders for the caller (session user id and email), through the same order-insert code as
place order, with prices from the catalog batch call:

| Order | Items | Payment | Timestamps |
|---|---|---|---|
| delivered | product 1 "Matte black" × 1, product 15 × 1 | card, last4 `4242` | placed now − 6 days, shipped now − 5 days, delivered now − 2 days |
| in-transit | product 6 "Slate" × 1 | `upi` | placed now − 1 day, shipped now − 12 hours |

- Both ship to the demo address (Priya Nair, 41 Residency Rd, Bengaluru 560025, +91 98450 01234) and get
  `estimated_delivery` = placed date + 5 days, `idempotency_key = NULL`, and one event per status (actor `system`,
  note `demo`).
- No reservation, no stock change, no cart or address book change.
- If any of the three products isn't active: 409 `unavailable`.
- The delivered order is inside the 30-day return window, so returns can be tested at once. e2e and the screenshot
  suite use the returned numbers instead of `1001`. In production, history comes from real orders moved along by admin
  status changes.

```json
{ "orders": [{ "orderNumber": "1007", "status": "delivered" }, { "orderNumber": "1008", "status": "in-transit" }] }
```

### Admin orders, returns and stats

Everything under `/api/orders/admin` sits behind `requireAdmin`, mounted once on the router. Admin reads see every
user's orders and returns, but never `pending` or `failed` orders.

Status transitions are forward-only and conditional: `UPDATE … WHERE id = $id AND status = $from`, setting the
transition's timestamp, plus the event insert, in one transaction. 0 rows on an existing record answer 409
`invalid_transition`. The CHECKs that tie statuses to timestamps are in [database.md](database.md).

| Record | From | To | Who | Sets |
|---|---|---|---|---|
| order | (insert) | `pending` | place order | `placed_at`, `estimated_delivery` |
| order | `pending` | `processing` | place order (event actor `user`) | — |
| order | `pending` | `failed` | saga or reconciler (`system`) | `idempotency_key = NULL`, `stock_release_pending` |
| order | `processing` | `in-transit` | admin | `shipped_at` |
| order | `in-transit` | `delivered` | admin | `delivered_at` |
| order | `processing` | `cancelled` | admin | `cancelled_at`, `stock_release_pending`, then release |
| return | (insert) | `requested` | `POST /returns` (`user`) | `requested_at` |
| return | `requested` | `approved` | admin | `approved_at` |
| return | `requested` | `rejected` | admin | `rejected_at` |
| return | `approved` | `received` | admin | `received_at` |
| return | `received` | `refunded` | admin | `refunded_at` |

```ts
type AdminOrder = Order & { userId: string; stockReleasePending: boolean };

type AdminReturn = Return & {
  userId: string;
  email: string;                       // the order's email
  allowedTransitions: ReturnStatus[];  // what the triage page may offer
  events: ReturnEvent[];               // oldest first
};

type AdminOrderDetail = AdminOrder & {
  events: OrderEvent[];                // oldest first
  allowedTransitions: OrderStatus[];   // processing: in-transit, cancelled; in-transit: delivered; otherwise none
  returns: AdminReturn[];              // this order's returns
};
```

#### GET /api/orders/admin/orders

| | |
|---|---|
| Query | `status?` (`processing` \| `in-transit` \| `delivered` \| `cancelled`), `q?` (1–100 characters), `page`, `pageSize` (1–200, default 12) |
| 200 | `Page<AdminOrder>`, sorted `placed_at DESC, order_number DESC` |
| Errors | 400, 401, 403, 503 |

`q` matches the order number exactly (after removing a leading `#`) or the email as a case-insensitive substring
(`strpos(lower(email), lower($q)) > 0`; no wildcards).

- An empty `status=` or `q=` is a 400, so web-kit leaves out filters that aren't set.
- Each row is an `AdminOrder`: the detail example below without `events`, `allowedTransitions` and `returns`. The
  admin orders page takes item names from the rows' snapshots and makes no catalog call.

```http
GET /api/orders/admin/orders?status=delivered&pageSize=200
```

```json
{
  "items": ["… one AdminOrder per row, newest first"],
  "total": 1,
  "page": 1,
  "pageCount": 1
}
```

#### GET /api/orders/admin/orders/:orderNumber

| | |
|---|---|
| Params | `orderNumber`: `^[1-9]\d{0,8}$` |
| 200 | `AdminOrderDetail` |
| Errors | 401, 403, 404 (unknown, `pending`, `failed` or malformed), 503 |

The detail page shows only `allowedTransitions` as actions.

Example: order 1002 from the `POST /api/orders` example after an admin shipped and delivered it and the shopper started
the return shown under `POST /returns`:

```http
GET /api/orders/admin/orders/1002
```

```json
{
  "orderNumber": "1002",
  "status": "delivered",
  "email": "priya@example.com",
  "placedAt": "2026-10-17T09:30:00.000Z",
  "estimatedDelivery": "2026-10-22",
  "shippedAt": "2026-10-18T08:00:00.000Z",
  "deliveredAt": "2026-10-20T15:10:00.000Z",
  "cancelledAt": null,
  "items": ["… the two items in the POST /api/orders example"],
  "subtotalCents": 26600,
  "taxCents": 2128,
  "deliveryCents": 0,
  "totalCents": 28728,
  "currency": "USD",
  "shipTo": {
    "name": "Priya Nair", "line1": "41 Residency Rd", "city": "Bengaluru",
    "postcode": "560025", "phone": "+91 98450 01234"
  },
  "payment": { "method": "card", "last4": "4242" },
  "userId": "Xk3v9QmT2pLw7RzA1nYc5HdF8jBs0GeU",
  "stockReleasePending": false,
  "events": [
    { "status": "processing", "actor": "user", "note": null, "at": "2026-10-17T09:30:00.000Z" },
    { "status": "in-transit", "actor": "admin", "note": "Handed to the courier", "at": "2026-10-18T08:00:00.000Z" },
    { "status": "delivered", "actor": "admin", "note": null, "at": "2026-10-20T15:10:00.000Z" }
  ],
  "allowedTransitions": [],
  "returns": [
    {
      "id": "5d1e2f3a-4b5c-4d6e-8f7a-9b0c1d2e3f4a", "returnNumber": "R1001", "orderNumber": "1002",
      "orderItemId": "0b6c5d4e-3f2a-4b1c-8d9e-0f1a2b3c4d5e", "productId": "1",
      "name": "Studio Over-Ear Monitor, matte black", "colour": "Matte black", "qty": 1,
      "reason": "damaged", "refundMethod": "original", "refundCents": 26784, "currency": "USD",
      "status": "requested", "requestedAt": "2026-10-21T10:00:00.000Z",
      "approvedAt": null, "rejectedAt": null, "receivedAt": null, "refundedAt": null,
      "userId": "Xk3v9QmT2pLw7RzA1nYc5HdF8jBs0GeU", "email": "priya@example.com",
      "allowedTransitions": ["approved", "rejected"],
      "events": [{ "status": "requested", "actor": "user", "note": null, "at": "2026-10-21T10:00:00.000Z" }]
    }
  ]
}
```

#### POST /api/orders/admin/orders/:orderNumber/status

| | |
|---|---|
| Params | `orderNumber`: `^[1-9]\d{0,8}$` |
| Body | `z.strictObject({ status: z.enum(["in-transit", "delivered", "cancelled"]), note: z.string().trim().max(500).optional() })` |
| 200 | `AdminOrderDetail` |
| Errors | 400, 401, 403, 403 `bad_origin`, 404, 409 `invalid_transition`, 503 |

- The target decides the source status: `in-transit` from `processing`, `delivered` from `in-transit`, `cancelled` from
  `processing`. The note goes on the event (actor `admin`).
- **Cancel releases stock.** One transaction sets `status = 'cancelled'`, `cancelled_at = now()` and
  `stock_release_pending = true` (WHERE `status = 'processing'`) and writes the event. After commit, order-service calls
  release and clears the flag on 2xx. If the release fails, the cancel still succeeds: the answer is 200 with
  `stockReleasePending: true`, and the reconciler retries.

```http
POST /api/orders/admin/orders/1002/status
Content-Type: application/json

{ "status": "delivered" }
```

```json
{
  "error": {
    "code": "invalid_transition",
    "message": "That status change isn't allowed from the current status.",
    "status": "processing",
    "allowedTransitions": ["in-transit", "cancelled"]
  }
}
```

#### GET /api/orders/admin/returns

| | |
|---|---|
| Query | `status?` (a `ReturnStatus`), `page`, `pageSize` (1–200, default 12) |
| 200 | `Page<AdminReturn>`, sorted `requested_at DESC, return_number DESC` |
| Errors | 400, 401, 403, 503 |

The `/admin/returns` triage page lists these with their `allowedTransitions` as actions. An empty `status=` is a 400,
so web-kit leaves it out for "All".

```http
GET /api/orders/admin/returns?status=requested&pageSize=200
```

```json
{
  "items": ["… one AdminReturn per row: the shape inside returns[] in the order detail example above"],
  "total": 1,
  "page": 1,
  "pageCount": 1
}
```

#### POST /api/orders/admin/returns/:id/status

| | |
|---|---|
| Params | `id`: the return's UUID |
| Body | `z.strictObject({ status: z.enum(["approved", "rejected", "received", "refunded"]), note: z.string().trim().max(500).optional() })` |
| 200 | `AdminReturn` |
| Errors | 400, 401, 403, 403 `bad_origin`, 404, 409 `invalid_transition`, 503 |

The source status follows the table: `approved` and `rejected` from `requested`, `received` from `approved`,
`refunded` from `received`. Nothing restocks; the admin uses the catalog stock delta if the item can be sold again.

```http
POST /api/orders/admin/returns/5d1e2f3a-4b5c-4d6e-8f7a-9b0c1d2e3f4a/status
Content-Type: application/json

{ "status": "approved", "note": "Photos confirm the damage." }
```

```json
{
  "id": "5d1e2f3a-4b5c-4d6e-8f7a-9b0c1d2e3f4a", "returnNumber": "R1001", "orderNumber": "1002",
  "orderItemId": "0b6c5d4e-3f2a-4b1c-8d9e-0f1a2b3c4d5e", "productId": "1",
  "name": "Studio Over-Ear Monitor, matte black", "colour": "Matte black", "qty": 1,
  "reason": "damaged", "refundMethod": "original", "refundCents": 26784, "currency": "USD",
  "status": "approved", "requestedAt": "2026-10-21T10:00:00.000Z",
  "approvedAt": "2026-10-21T14:05:00.000Z", "rejectedAt": null, "receivedAt": null, "refundedAt": null,
  "userId": "Xk3v9QmT2pLw7RzA1nYc5HdF8jBs0GeU", "email": "priya@example.com",
  "allowedTransitions": ["received"],
  "events": [
    { "status": "requested", "actor": "user", "note": null, "at": "2026-10-21T10:00:00.000Z" },
    { "status": "approved", "actor": "admin", "note": "Photos confirm the damage.", "at": "2026-10-21T14:05:00.000Z" }
  ]
}
```

#### GET /api/orders/admin/stats

| | |
|---|---|
| 200 | `OrderStats` |
| Errors | 401, 403, 503 |

```ts
type OrderStats = {
  orders: { total: number; processing: number; inTransit: number; delivered: number; cancelled: number };
  revenueCents: Cents;          // sum of total_cents over processing, in-transit and delivered orders
  refundedCents: Cents;         // sum of refund_cents over refunded returns
  currency: "USD";
  returns: { requested: number; approved: number; rejected: number; received: number; refunded: number };
  stockReleasePending: number;  // orders still waiting for a release; should be 0
};
```

The admin overview combines this with `GET /api/catalog/admin/stats` and auth-service's user list.

```json
{
  "orders": { "total": 5, "processing": 1, "inTransit": 1, "delivered": 2, "cancelled": 1 },
  "revenueCents": 152318,
  "refundedCents": 0,
  "currency": "USD",
  "returns": { "requested": 1, "approved": 0, "rejected": 0, "received": 0, "refunded": 0 },
  "stockReleasePending": 0
}
```

### Changes from the order-service skeleton

The skeleton in `services/order-service` had draft code that this design replaces. The schema commit (0257fbc) did
the schema; B3 does the rest:

- `db/schema.ts` (done): the text `id` (the order number) became a UUID `id` plus `order_number` from
  `order_number_seq`; the `order_status` pgEnum became text with a CHECK; `delivery_date` became `estimated_delivery`
  plus the status timestamps; the `ship_to` jsonb and the `payment` display text became columns (`payment_method`,
  `payment_last4`); `order_items` ids became UUIDs, because the API exposes them ([database.md](database.md)).
- `GET /api/orders` takes `page` and `pageSize` instead of the draft's `limit` (max 50) and `status`, and answers
  `Page<Order>` instead of `{ orders }`.
- `orders.routes.ts` mounts `requireUser` on everything. Phase 2 mounts the public routes (`POST /cart/price`,
  `POST /track`) before the user router and the admin router separately.
- `OrdersService.listForUser` stops answering 501, and the skeleton's 501 test goes.
