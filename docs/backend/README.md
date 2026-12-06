# NextShop backend

This folder holds the approved design and build plan for NextShop's backend: catalog-service and order-service with
their own databases, service-kit and web-kit 0.2.0, the four zones moved from mock data onto the APIs, and the AWS
rollout. It's written for the four developers and for a Claude Code session in a separate terminal that implements it
phase by phase.

**To start a phase:** open a terminal at the workspace root (your nextshop-infra checkout), start Claude Code there and
paste the [kickoff prompt](#kickoff-prompt). The design is final. Implement it; don't redesign it. If the code makes
part of it impossible, stop and ask.

## What this is and why

Phase 1 shipped the whole UI on mock data:

- web-kit compiles a 72-product catalog in 12 departments (`commerce/catalog.ts`, `commerce/taxonomy.ts`) into every
  zone.
- Shopper state lives in per-browser JSON cookies: `cart`, `wishlist`, `checkout` and `orders`
  ([contracts.md §5](../contracts.md#5-cookie-contracts-demo-state-until-phase-2)).
- Orders never change status, returns aren't saved, the address book is derived from the checkout cookie and past
  orders, and every signed-in user sees the same two seed orders (`SEED_ORDERS` in `commerce/orders.ts`).
- catalog-service and order-service are skeletons: one route each that answers 501, draft Drizzle schemas, no
  migrations. (Since then catalog-service has been built: B2 is done except the internal reservation API, and the
  storefront's catalog pages read it. order-service has its schema and migrations, the start of B3. The status under
  [Phases](#phases) has the detail.)

The backend makes this real. catalog-service owns the catalog and stock in `catalog_db`, order-service owns carts,
orders and returns in `order_db`, and the zones read and write through them. Of the Phase 1 commerce cookies only
`cart` (for guests) and `checkout` (checkout progress) keep a job. The services' deploy path is mostly staged already:
ECR repositories, the `nextshop-deploy` SSM document, the compose `phase2` profile, Caddy routes, database roles and
databases, env rendering and backups. So the backend ships as an additive release on top of the base AWS deploy in
[deploy.md](../deploy.md), which runs auth-service and the four zones on mock data.

The other docs call this work "Phase 2" (the compose profile `phase2`, `set-repo-vars.mjs --phase2`). Here it is split
into phases B1 to B7.

## Fixed decisions

### Product decisions

| Decision | What it means here |
|---|---|
| Full commerce backend | Catalog with stock, cart, wishlist, addresses, orders with a status history, returns, guest order tracking, and admin management of products, stock, orders and returns, with real dashboard numbers |
| Simulated payments | No payment provider and no card data. An order stores `payment_method` (`card`, `upi` or `netbanking`) and, for cards, `payment_last4` |
| Stock tracking with reservation at checkout | Placing an order reserves stock in catalog-service with a conditional decrement (`stock >= qty`). A failed order or an admin cancel gives it back exactly once. Returns never restock automatically |
| Placeholder images | `products.image_url` exists and stays null for now; the UI keeps its placeholders |

### Design decisions

The design was reviewed in three read-only passes against the code (frontend coverage, data integrity, security and
ops), and the review's 24 changes are folded in. The detail is in the linked docs.

- **Ownership.** auth-service is unchanged. catalog-service (`catalog_db`) owns taxonomy, products, colours, stock and
  reservations, search and counts, and admin product management. order-service (`order_db`) owns the cart, wishlist,
  addresses, order placement, orders and their history, returns, guest tracking, admin order and return management,
  and stats. There are no foreign keys across databases: user ids are Better Auth's 32-character text ids, and order
  items snapshot the product's name, colour and price.
- **Contract.** The zod schemas in each service are the source of truth. A test generates `openapi.json` from them
  (without `/internal`), which is committed; CI fails when it's stale. Outside production each service also serves its
  document at `/api/<svc>/openapi.json`, for the Swagger UI at http://localhost:3000/api/docs
  ([local-dev.md](../local-dev.md#api-docs)). web-kit validates every response with zod. ([api.md](api.md))
- **Two web-kit clients** in `src/api/client.ts` ([integration.md](integration.md)):
  - `catalogFetch` for public catalog GETs. It sends no cookie or request headers, because Next 16 puts request headers
    in the fetch-cache key, and uses `next: { revalidate: 30 }` without tags (each zone is its own process).
  - `serviceFetch` for everything personal or admin. Like `authFetch`, it forwards `Cookie` and `X-Forwarded-For`,
    sends `Origin: PUBLIC_URL`, and uses `cache: "no-store"`.
  - Base URLs come from `CATALOG_INTERNAL_URL` and `ORDER_INTERNAL_URL`, required in production with no localhost
    fallback. catalog-service sends `Cache-Control: public, max-age=30, stale-while-revalidate=60` on public reads
    only; `/admin/*` and `/internal/*` send `private, no-store`. Stock on the PDP can be 30 s stale; place-order is
    authoritative.
- **Internal routes.** order-service calls catalog-service's `/internal/*`, mounted at the app root and never under
  `/api/catalog`, so Caddy can't route them; a test asserts `/api/catalog/internal/...` answers 404. `X-Internal-Token`
  is checked by comparing SHA-256 digests with `timingSafeEqual`, and it fails closed: a production service refuses to
  start without an `INTERNAL_API_TOKEN` of at least 32 characters (SSM `internal-api-token`).
- **Ownership rule.** The user id comes only from `res.locals.user.id`. Every by-id query carries `AND user_id = $me`
  in the same SQL statement. Another user's resource answers 404, never 403. Each admin router mounts `requireAdmin`
  once. B3 isn't done until a two-user test covers every by-id route.
- **Money and ids.** Integer cents in the database and the API (fields end in `Cents`), currency `USD`.
  `taxCents = Math.round(subtotalCents * 8 / 100)`, delivery is 0, and the estimated delivery is the placed date plus 5
  days. Product ids are integer identities seeded 1–72 with the sequence advanced past them, exposed as strings, so
  `/products/1` keeps working. Orders have an internal UUID plus an `orderNumber` from `order_number_seq` (starts at
  1002; numbers can have gaps), and web-kit's `Order.id` is the order number. Returns are numbered `R1001`, `R1002`…
  from `return_number_seq`.
- **Statuses** are text columns with CHECK constraints, not pgEnum: Drizzle applies a batch of migrations in one
  transaction, and a new enum value can't be used in the transaction that adds it. Transitions are forward-only
  conditional updates (`UPDATE … WHERE status = $from`), and 0 rows answers 409 `invalid_transition`. Each transition
  sets its timestamp (CHECK-enforced) and writes an event. ([database.md](database.md))
  - Order: `pending` and `failed` are internal and filtered out of every read; `processing → in-transit → delivered`;
    `processing → cancelled` (admin only).
  - Return: `requested → approved | rejected`; `approved → received → refunded`.
- **Placing an order.** order-service coordinates, and the order row is the source of truth ([api.md](api.md)).
  1. `POST /api/orders` takes `{address, payment, expectedTotalCents}` with `Idempotency-Key: <checkoutId>`. A replay
     returns the placed order or resumes a pending one.
  2. order-service prices the caller's own cart through catalog's batch call. A blocked line answers 409
     `unavailable`; a total that differs from `expectedTotalCents` answers 409 `price_changed`.
  3. It inserts the order as `pending`, with its items and totals, in one transaction.
  4. It calls `PUT /internal/stock/reservations/:orderId`. The call is idempotent (an existing reservation returns its
     stored outcome), locks the product rows (`FOR UPDATE ORDER BY id`) and decrements with `stock >= qty`; a
     shortfall answers 409 `out_of_stock`.
  5. On success, one transaction moves the order to `processing`, writes the event, removes the ordered cart lines and
     upserts the ship-to address.
  6. On a 409 the order goes to `failed` (its key nulled) and is released. On a timeout or 5xx it stays `pending` and
     the caller gets 503 `busy`; a retry with the same key resumes.
  7. Release is idempotent: it restocks once and leaves a tombstone, so a late reserve is refused
     (`reservation_released`). Admin cancel sets `stock_release_pending`, then releases.
  8. A reconciler (at startup, then every 60 s) fails pending orders older than 5 minutes and retries pending releases.
- **Guest cart.** Guests keep the `cart` cookie, priced by the public `POST /api/orders/cart/price`. Once a shopper is
  signed in, web-kit's zone proxy (Node runtime in Next 16) merges the cookie server-side: it calls
  `POST /api/orders/cart/merge` with a 2 s timeout, strips `cart` from the forwarded request and deletes it. The merge
  is idempotent: `qty = min(10, max(account, guest))` per line, and guest-only lines are appended up to 50. On a 401,
  timeout or 5xx the cookie stays and the next request retries. Email, Google and register flows need no changes.
- **Checkout id.** `savePayment` (a Server Action) adds a `checkoutId` (UUID) to the `checkout` cookie, and
  `clearCheckout` removes it. The review page renders `GET /api/orders/cart`, posts `expectedTotalCents`, and disables
  "Place order" when `canCheckout` is false. Failures come back as `?error=stock|unavailable|price|busy`.
- **Search.** No `pg_trgm`. The view `product_search` joins products to taxonomy names. Every term must match:
  `strpos(lower(text), term) > 0`, also tried with a trailing "s" removed, and there are no wildcards. Sorts, page
  clamping and `facets.types` reproduce web-kit's `runCatalogQuery` exactly; parity tests compare against the web-kit
  fixture.
- **Taxonomy** stays static in web-kit (`commerce/taxonomy.ts`) as the single source of truth. The catalog seed
  migration is generated from it, and a check asserts `GET /api/catalog/departments` matches it. Product data leaves
  web-kit's runtime; the PDP's active department arrives through a small client context.
- **Errors and logs.** Error codes are lowercase snake_case, like service-kit's existing ones. service-kit's
  `toAppError` unwraps `DrizzleQueryError` and maps SQLSTATE 23505 to 409 `conflict`, 23503 and 23514 to 422
  `constraint_violation`, and 40P01, 40001, 55P03 and 57014 to 503 `db_busy`. Postgres error text is never echoed.
  Logs are PII-safe: an `err` serializer drops query params, `maskEmail` masks emails, and `x-internal-token` is
  redacted.
- **Behaviour fixes.** The wishlist and `saveForLater` require sign-in. The seed orders are replaced by
  `POST /api/orders/demo-orders`, mounted only when `DEMO_ORDERS_ENABLED=true` (dev and CI); it creates a delivered and
  an in-transit order with real dates for the caller. Returns are allowed for 30 days from `delivered_at`, one open
  return per order item, for the full line quantity, refunding the line plus its tax.
- **Resilience.** `getShellData` treats an order-service outage like an auth outage: it returns
  `commerceUnavailable: true`, the header hides the counts, and the page still renders. Cart writes never fall back to
  the cookie when auth-service is down.
- **Migrations.** drizzle-kit SQL, including the seed, is committed and copied into the image. service-kit's
  `migrate()` runs at startup: it waits for the database, takes an advisory lock, and refuses an out-of-order journal
  before running Drizzle's migrator. CI runs `drizzle-kit check`. Expand/contract is a written rule; the nightly
  `pg_dumpall` is the backstop, plus a manual `backup.sh` before any destructive migration.
- **Rollout.** Zone deploys are switched off before the first B4/B5 merge. The services deploy first (they're
  additive), then the four zones go live together in one cut-over window and roll back together. There is no
  single-zone rollback, because cart state would split between cookies and `order_db`.
  ([deployment.md](deployment.md))

### Deliberately left out

The review dropped these as heavier than 4–5 users need, or replaced them with something simpler. Don't add them back:

- a timed stock sweeper, `/commit` or `/restock` calls, and a `stock_committed_at` column
- a `carts` table and a `return_items` table
- `pg_trgm`, trigram indexes, and denormalised search or path columns
- `POST /checkout/quote` (signed-in pages use `GET /api/orders/cart`, guests `POST /api/orders/cart/price`),
  `POST /addresses`, a customer cancel route, `facets.departments`, `product_specs` and product descriptions
- a client-side guest-cart merger, an `/auth/continue` merge handler, and a `COMMERCE_BACKEND` switch with two code
  paths
- fetch-cache tags on catalog reads (`revalidateTag` in one zone can't reach another)
- per-deploy database dumps, and serving `openapi.json` in production. Local dev serves it, for the Swagger UI at
  `/api/docs` (added 2026-11-20 on request; `API_DOCS_ENABLED` keeps it off in production).
- pgEnum columns
- a `mergeId` in the guest cookie, per-cart advisory locks for the line and wishlist caps, an `expectedUpdatedAt`
  check on admin `PATCH`, server-side filters for the admin products table, a migration-SQL linter, and IPv6 /64 keys
  in the `/track` limiter

## Architecture

```mermaid
flowchart TB
  browser["Browser"]
  cf["CloudFront<br/>TLS, caches only the static build assets"]

  subgraph host["EC2 t4g.small: one Docker Compose network"]
    caddy["Caddy :80<br/>routes by path segment"]
    zones["Zones, Next.js 16<br/>storefront, checkout, account, admin"]
    auth["auth-service<br/>/api/auth/*"]
    catalog["catalog-service<br/>/api/catalog/*, /internal/*, /readyz"]
    orders["order-service<br/>/api/orders/*, /readyz"]
    subgraph pg["postgres:17"]
      authdb[("auth_db")]
      catalogdb[("catalog_db")]
      orderdb[("order_db")]
    end
  end

  browser -->|https| cf
  cf -->|"http + X-Origin-Verify"| caddy
  caddy -->|"pages, /*-static/*"| zones
  caddy -->|"/api/auth/*"| auth
  caddy -->|"/api/catalog/*"| catalog
  caddy -->|"/api/orders/*"| orders
  zones -.->|"catalogFetch: public GETs, revalidate 30 s"| catalog
  zones -.->|"serviceFetch: admin calls"| catalog
  zones -.->|"serviceFetch: cart, orders, returns<br/>proxy: guest-cart merge"| orders
  zones -.->|"getSession"| auth
  orders -.->|"GET /api/catalog/products/batch<br/>/internal/stock/reservations/:orderId<br/>+ X-Internal-Token"| catalog
  catalog -.->|"requireAdmin: get-session"| auth
  orders -.->|"requireUser, requireAdmin: get-session"| auth
  auth --> authdb
  catalog --> catalogdb
  orders --> orderdb
```

Solid arrows go through the gateway. Dotted arrows are server-to-server calls on the compose network; they never pass
through Caddy. Caddy routes only `/api/auth/*`, `/api/catalog/*` and `/api/orders/*` to the services, so `/internal/*`
and `/readyz` can't be reached from outside. Locally it's the same picture without CloudFront: Caddy in Docker on
http://localhost:3000, the apps on your PC (zones 3100–3103, services 4000–4002), Postgres on `127.0.0.1:55432`, and
the internal URLs `http://localhost:4001` (catalog) and `http://localhost:4002` (orders).

### Who calls whom

| From | To | How | Credentials |
|---|---|---|---|
| Zone server code (pages, Server Actions) | catalog-service public reads | `catalogFetch` → `CATALOG_INTERNAL_URL` | none; cached 30 s per zone |
| Zone server code | order-service, catalog-service admin routes | `serviceFetch` → `ORDER_INTERNAL_URL`, `CATALOG_INTERNAL_URL` | the shopper's forwarded `Cookie`, checked by `requireUser` / `requireAdmin` |
| Zone proxy | `POST /api/orders/cart/merge` | `ORDER_INTERNAL_URL`, 2 s timeout | the forwarded `Cookie` |
| order-service | catalog-service `GET /api/catalog/products/batch` and `/internal/stock/reservations/:orderId` | `serviceClient()` → `CATALOG_INTERNAL_URL` | `X-Internal-Token` on `/internal/*` only; never a cookie |
| catalog-service, order-service | auth-service `get-session` | `AUTH_INTERNAL_URL` (unchanged) | the forwarded `Cookie` |

The UI reaches the services only through zone server code. Caddy still exposes `/api/catalog/*` and `/api/orders/*`
publicly, so every route there is guarded as if a browser called it: `requireSameOrigin` on writes, `requireUser` or
`requireAdmin` on personal and admin routes.

### Who owns what

| Service | Database (owner role) | Tables | Public prefix | Root-only routes |
|---|---|---|---|---|
| auth-service | `auth_db` (`auth_user`) | Better Auth's tables, unchanged | `/api/auth` | `/healthz` |
| catalog-service | `catalog_db` (`catalog_user`) | `departments`, `categories`, `products`, `product_colours`, `stock_reservations`, `stock_reservation_items`, view `product_search` | `/api/catalog` | `/internal/*`, `/readyz`, `/healthz` |
| order-service | `order_db` (`order_user`) | `cart_items`, `wishlist_items`, `addresses`, `orders`, `order_items`, `order_events`, `returns`, `return_events`; sequences `order_number_seq` (from 1002) and `return_number_seq` (from 1001) | `/api/orders` | `/readyz`, `/healthz` |

`/api/catalog/healthz` and `/api/orders/healthz` stay as they are
([contracts.md §2](../contracts.md#2-route-ownership)).

### Names used everywhere

Use these exact names in code, tests and docs.

**New environment variables.** `DATABASE_URL`, `AUTH_INTERNAL_URL`, `PUBLIC_URL`, `LOG_LEVEL`, `GIT_SHA` and `PORT`
are unchanged.

| Variable | Read by | Local | Production |
|---|---|---|---|
| `CATALOG_INTERNAL_URL` | zones, order-service | `http://localhost:4001` | `http://catalog-service:4000`; required |
| `ORDER_INTERNAL_URL` | zones | `http://localhost:4002` | `http://order-service:4000`; required |
| `INTERNAL_API_TOKEN` | catalog-service, order-service | optional: both fall back to the same built-in development token; if you set it, set the same value in both services' `.env` | SecureString `/nextshop/prod/internal-api-token`, written by render-env; required, at least 32 characters |
| `DEMO_ORDERS_ENABLED` | order-service | `true` | never set; only `"true"` mounts `POST /api/orders/demo-orders`, so it's `true` in dev and CI only |

**Headers.** `Idempotency-Key` on `POST /api/orders` (the value is the `checkoutId`). `X-Internal-Token` on
order-service's `/internal/*` calls only. `X-Request-Id` is propagated: service-kit's `httpLogger` already reuses a
sane incoming id and echoes it, and `serviceClient()` forwards it.

**Paths.** Public APIs under `/api/catalog/*` and `/api/orders/*`. Internal routes only at catalog-service's app root,
under `/internal/*`. Readiness is `GET /readyz` at each service's root: its own database only, `SELECT 1` with a 2 s
timeout. The existing `/healthz` and `/api/<svc>/healthz` don't change.

**Values** (the API uses the database values):

| Field | Values |
|---|---|
| Order status | `pending`, `failed` (both internal, never returned by any read), `processing`, `in-transit`, `delivered`, `cancelled` |
| Return status | `requested`, `approved`, `rejected`, `received`, `refunded` |
| Product status | `draft`, `active`, `archived` |
| Reservation status | `reserved`, `released` |
| Event actor | `user`, `admin`, `system` |
| Return reason | `changed_mind` ("Changed my mind"), `damaged` ("Arrived damaged or faulty"), `not_as_described` ("Not as described"), `wrong_item` ("Wrong item sent"), `doesnt_fit` ("Doesn't fit") |
| Refund method | `original`, `credit` |
| Payment method | `card`, `upi`, `netbanking` |
| Cart line availability | `in_stock`, `low_stock` (stock ≤ 5, shown as "Only N left"), `out_of_stock`, `unavailable` |

**New error codes**, next to service-kit's existing `validation_failed`, `unauthorized`, `forbidden`, `not_found`,
`bad_origin` and `auth_unavailable`:

| Code | Status | Meaning |
|---|---|---|
| `conflict` | 409 | A unique violation that no handler maps more specifically |
| `constraint_violation` | 422 | A foreign key or check violation |
| `db_busy` | 503 | A transient database error (SQLSTATE 40P01, 40001, 55P03, 57014) |
| `rate_limited` | 429 | Too many `/track` attempts |
| `out_of_stock` | 409 | Not enough stock to reserve, or an admin stock delta that would take stock below zero |
| `price_changed` | 409 | The place-order total no longer matches `expectedTotalCents` (internally: a reserve line's unit price changed) |
| `unavailable` | 409 | Place-order found a blocked cart line (the cart's `canCheckout` is false) or an empty cart; or a product that isn't active (a single-line cart add, a wishlist save, reserve, demo orders) |
| `line_max_qty` | 409 | The cart line is already at 10 |
| `cart_full` | 409 | The cart already has 50 lines |
| `wishlist_full` | 409 | The wishlist already has 100 items |
| `already_returned` | 409 | The order item already has an open return |
| `not_eligible` | 409 | The item can't be returned (not delivered, or more than 30 days since delivery) |
| `invalid_transition` | 409 | The status isn't the one the transition starts from |
| `reservation_released` | 409 | Internal only: a reserve for an order whose reservation was already released |
| `busy` | 503 | A catalog-service call from order-service timed out or failed: place-order (retry with the same key), cart pricing, a wishlist save, demo orders |
| `internal_unauthorized` | 401 | A missing or wrong `X-Internal-Token` |

**Limits.** 1–10 per cart line, 50 lines per cart, 100 wishlist items. `pageSize` defaults to 12 and is at most 48
(admin lists: 200). Address fields are at most 80 (`name`), 120 (`line1`), 60 (`city`), 12 (`postcode`) and 24
(`phone`) characters.

## The docs in this folder

| File | What's in it |
|---|---|
| [README.md](README.md) | This page: scope and decisions, architecture, phase checklist, kickoff prompt, working rules, local setup, definition of done |
| [api.md](api.md) | Conventions (envelope, pagination, ownership rule, error mapping, idempotency, caching headers), then every endpoint of both services: method, path, auth, request and response schema, errors, example |
| [database.md](database.md) | ERD, full table definitions for `catalog_db` and `order_db` (types, constraints, indexes), status transition tables, migration strategy, the seed migration, demo data |
| [integration.md](integration.md) | web-kit 0.2.0 and the four zones: the file-by-file switch from mock data and cookies to the APIs, the proxy guest-cart merge, checkout changes, the new account and admin screens, and the coverage table |
| [deployment.md](deployment.md) | The AWS rollout: infra changes, secrets, memory and heap, migrations in deploys, rollout order, the zone cut-over window, smoke and e2e, rollback |
| [execution-plan.md](execution-plan.md) | Phases B1–B7: tasks per repo, acceptance criteria with named tests, estimates, parallel work, team assignment |

For every phase, read [execution-plan.md](execution-plan.md) first (its tasks and acceptance criteria), then:

| Phase | Also read |
|---|---|
| B1 | api.md conventions (errors, pagination, internal routes, readiness, rate limits, logging); database.md migration strategy |
| B1b | deployment.md infra changes, secrets, memory and heap |
| B2 | api.md catalog endpoints and internal routes; database.md `catalog_db` and the seed migration |
| B3 | api.md order endpoints and the place-order saga; database.md `order_db`, transitions and demo data |
| B4 | integration.md web-kit 0.2.0; api.md response schemas |
| B5 | integration.md zones and the coverage table |
| B6 | integration.md coverage table; deployment.md smoke and production e2e |
| B7 | deployment.md, all of it |

## Phases

### Roles

| Role | Phases | Repos | Person |
|---|---|---|---|
| Platform | B1, B1b, B4, B7 | service-kit, nextshop-infra, web-kit | |
| Catalog | B2 | catalog-service | |
| Orders | B3 | order-service | |
| Frontend | B5, B6 | storefront, checkout, account, admin, nextshop-infra (`e2e/`, `e2e.yml`) | |

Put a name in each row when you assign the roles. The platform owner also owns both kit releases, and runs B7 with the
account owner (the person who owns the GitHub repos and the AWS account).

### Order

An arrow means the phase on the right can't pass its gate until the phase on the left has passed its own. Work can
start earlier, as the bullets say.

```mermaid
flowchart LR
  B1["B1<br/>service-kit 0.2.0"] --> B2["B2<br/>catalog-service"]
  B1 --> B3["B3<br/>order-service"]
  B1b["B1b<br/>infra"]
  B2 --> B4["B4<br/>web-kit 0.2.0"]
  B3 --> B4
  B4 --> B5["B5<br/>zones, PRs open"]
  B5 --> B6["B6<br/>e2e"]
  B1b --> B7["B7<br/>rollout and cut-over"]
  B2 --> B7
  B3 --> B7
  B6 --> B7
```

- B1 comes first. B2 and B3 need service-kit 0.2.0 published, because their CI installs it from GitHub Packages, and
  api.md freezes when B1 is released.
- B2 and B3 run in parallel. B1b runs right after B1 (same owner), alongside them; nothing in it waits for B1's code.
  Merging its pull request starts sync-host, so once the base AWS deploy is live it merges in B7 step 2, right after
  step 1 has created the token.
- B4 starts once api.md is frozen and can run alongside B2 and B3. Release web-kit 0.2.0 once its clients pass against
  the merged B2 and B3 services locally.
- The four B5 zones run in parallel against the local web-kit. Their CI turns green once web-kit 0.2.0 is published
  and pinned, and their PRs stay open until the cut-over window.
- B6 needs B2 to B5 running locally.
- In B7 the services can deploy as soon as B1b, B2 and B3 are merged. The zone cut-over waits for B5 and B6.

| Phase | Owner | Repos | Starts when | Gate |
|---|---|---|---|---|
| B1 | Platform | service-kit | Now | Tests green; PR merged; service-kit 0.2.0 published; catalog-service and order-service pinned to it; api.md frozen |
| B1b | Platform | nextshop-infra | Right after B1 | Infra CI green; PR merged (in B7 step 2 once the base AWS deploy is live, so the token exists first) |
| B2 | Catalog | catalog-service | service-kit 0.2.0 is published | CI green with a Postgres service container; all three B2 PRs merged |
| B3 | Orders | order-service | service-kit 0.2.0 is published | CI green with a Postgres service container; all four B3 PRs merged |
| B4 | Platform | web-kit; nextshop-infra (contracts.md, screens.md) | api.md is frozen | Tests green; zone deploys disabled before the merge; PR merged; live API check green against merged B2 and B3; web-kit 0.2.0 published; the zones' B5 branches pinned to it |
| B5 | Frontend | storefront, checkout, account, admin | B4 is under way (the zones build against the local web-kit) | Four draft PRs with web-kit 0.2.0 pinned and CI green. Merged only in the cut-over window |
| B6 | Frontend | nextshop-infra (`e2e/`, `e2e.yml`) | B2 to B5 run locally | Full suite green locally, plus one green `e2e.yml` run before the cut-over |
| B7 | Platform with the account owner | nextshop-infra, the AWS account | The base AWS deploy ([deploy.md](../deploy.md)) is done; B1b, B2 and B3 merged (services); B5 and B6 done (cut-over) | Smoke and the production e2e subset green after the cut-over; memory check passed; docs updated |

### Status (2026-11-20)

Each repo commits straight to `main`; this project uses no pull requests.

- **B1 done.** service-kit 0.2.0 is published. catalog-service and order-service pin it; auth-service stays on 0.1.0.
- **B2 done, except the internal reservation API** (`PUT /internal/stock/reservations/:orderId` and its release). It
  waits for checkout to move onto order-service, and catalog-service's README lists it under "Not built yet".
- **B3 paused.** order-service's foundation, cart, wishlist and addresses, and place-order slices are committed locally
  and not pushed. The order reads and reconciler, returns, tracking and admin slices aren't built.
- **B4 and B5, catalog part only.** web-kit 0.2.0 adds the catalog-service client, and the storefront's home,
  `/products`, `/category/...`, `/search` and product pages read catalog-service. Cart, checkout, orders, wishlist,
  account, returns, tracking and the admin zone still run on web-kit's compiled mock data. These zone changes are on
  `main` rather than in draft PRs, because deploys are switched off (next point).
- **B6, catalog part.** `e2e/tests/catalog.spec.ts` checks those pages against the API and catalog_db's product
  states (low stock, sold out, archived, draft). The whole suite is green locally.
- **B1b and B7 are paused** with the AWS rollout. The Oracle VM keeps serving the web-only mock-data site:
  `DEPLOY_ENABLED=false` on auth-service and the four zones, so pushing to `main` doesn't deploy.
- The four zones, and web-kit's dev dependencies, are on Next.js 16.4.6 for the 16.4.x security fixes.

To run it locally, see [Local setup for backend work](#local-setup-for-backend-work).

### Checklist

Tick items as they merge, in the phase's nextshop-infra pull request or a docs-only one (docs-only changes skip CI).
[execution-plan.md](execution-plan.md) has the acceptance criteria and the named tests behind each line.

#### B1: service-kit 0.2.0 (Platform)

- [x] `toAppError(err)` unwraps `DrizzleQueryError` (SQLSTATE and constraint name on `err.cause`) and maps 23505 to
  409 `conflict`, 23503 and 23514 to 422 `constraint_violation`, and 40P01, 40001, 55P03 and 57014 to 503 `db_busy`,
  never echoing Postgres text
- [x] Logging: an `err` serializer that drops query params, `x-internal-token` in the redact paths, `isHealthCheck`
  also matching `/readyz`, and `maskEmail` (from auth-service's `src/allowlist.ts`) exported for every log line that
  carries an email
- [x] `migrate(fn)`: waits for the database, takes an advisory lock, refuses an out-of-order journal, then runs `fn`
  (Drizzle's migrator)
- [x] `internalAuth()`: compares SHA-256 digests of `X-Internal-Token` with `timingSafeEqual`, fails closed, answers
  401 `internal_unauthorized`
- [x] `serviceClient()`: timeouts and `X-Request-Id` propagation; `X-Internal-Token` only on `/internal/*` calls, and
  never a cookie on them
- [x] Pagination helpers: `page` and `pageSize` (default 12, max 48, admin max 200), clamping, and
  `{items, total, page, pageCount}`
- [x] `readinessRouter()`: `GET /readyz` at the app root, own database only, `SELECT 1` with a 2 s timeout
- [x] A capped in-memory rate limiter (about 10k keys, TTL sweep) answering 429 `rate_limited`
- [x] Tests, including: a wrapped 23505 maps to 409, and a logged `DrizzleQueryError` contains no params
- [x] Released as 0.2.0; `bump-kit` run; the catalog-service and order-service pins committed on their phase
  branches; auth-service's bump discarded or shipped deliberately on its own

#### B1b: infra (Platform)

- [ ] `aws/cloudshell-secrets.sh` generates `internal-api-token` (SecureString `/nextshop/prod/internal-api-token`)
- [ ] `deploy/bin/render-env.sh` writes `INTERNAL_API_TOKEN=$(param internal-api-token)` for catalog-service and
  order-service (not `require`d: a missing secret mustn't break host syncs, and the services' zod enforces it),
  `CATALOG_INTERNAL_URL=http://catalog-service:4000` for order-service, and `CATALOG_INTERNAL_URL` plus
  `ORDER_INTERNAL_URL=http://order-service:4000` for the four zones
- [ ] `deploy/compose.yml`: catalog-service and order-service run with `--max-old-space-size=80` at `mem_limit: 128m`,
  and their healthcheck hits `/readyz`
- [ ] `aws/stack.yaml`: `InstanceType` AllowedValues gain `t4g.medium`, the documented paid fallback
- [ ] `scripts/set-repo-vars.mjs` gains `--only <repo,...>`
- [ ] [contracts.md §3](../contracts.md#3-environment-variables), [env-matrix.md](../env-matrix.md),
  [deploy.md](../deploy.md) (§3 `internal-api-token`, §7 `--only`), [runbooks.md](../runbooks.md) ("Check memory",
  "Check health", "Pause deploys") and `scripts/README.md` match the change

#### B2: catalog-service (Catalog)

- [x] Schema per database.md: `departments`, `categories` (UNIQUE NULLS NOT DISTINCT
  `(department_id, parent_id, slug)`), `products` (identity `id`, `stock >= 0`, `compare_at_cents > price_cents`,
  status `draft | active | archived`), `product_colours`, `stock_reservations`, `stock_reservation_items`, and the
  view `product_search`
- [x] Migrations committed, with the custom seed migration generated from web-kit's fixture: taxonomy, products 1–72
  (`OVERRIDING SYSTEM VALUE`, then `setval`), colours, and starting stock with a few low-stock items. The generator,
  `scripts/generate-seed.mjs`, reads the published web-kit 0.1.0 and also writes the parity fixture. `migrate()` runs
  at startup, and the Dockerfile copies `migrations/`
- [x] Public reads with `Cache-Control: public, max-age=30, stale-while-revalidate=60`: `GET /api/catalog/departments`,
  `/products`, `/products/:id` (drafts 404), `/products/batch?ids=` and `/search/refine?q=`, with parity tests against
  web-kit's `runCatalogQuery`
- [x] Admin, with `requireAdmin` mounted once and `private, no-store`: `GET` and `POST /admin/products` (lists up to
  `pageSize=200`), `GET` and `PATCH /admin/products/:id` (PATCH never touches stock),
  `POST /admin/products/:id/stock {delta, note}` (409 if stock would go negative), and `GET /admin/stats`
- [ ] Root `PUT /internal/stock/reservations/:orderId` and `POST /internal/stock/reservations/:orderId/release` behind
  `internalAuth()`, both idempotent, plus a test that `/api/catalog/internal/...` answers 404
- [x] `GET /readyz`, `trust proxy` set to `uniquelocal`, and `INTERNAL_API_TOKEN` in the env schema (required in
  production)
- [x] `openapi.json` generated by a test and committed. CI runs the tests against a Postgres service container, runs
  `drizzle-kit check`, and fails if `drizzle-kit generate` would add files
- [x] Docker smoke: the image migrates and seeds an empty database under `--memory=128m` and `GET /readyz` answers
  200; the service's README no longer says "Skeleton"

#### B3: order-service (Orders)

- [ ] Schema per database.md, replacing the draft (its `pgEnum` and text order ids go): `cart_items` (primary key
  `(user_id, product_id, colour)`, `colour NOT NULL DEFAULT ''`), `wishlist_items`, `addresses`, `orders`,
  `order_items`, `order_events`, `returns` (unique index `returns_one_open_per_item`), `return_events`, and the
  sequences `order_number_seq` (start 1002) and `return_number_seq` (start 1001). Migrations committed, `migrate()` at
  startup, and the Dockerfile copies `migrations/`
- [ ] Cart: `GET /api/orders/cart`, `POST /cart/items`, `PUT /cart/items`, `POST /cart/merge`, and the public
  `POST /cart/price`
- [ ] Wishlist (`GET /wishlist`, `PUT` and `DELETE /wishlist/:productId`) and addresses (`GET /addresses`,
  `PATCH /addresses/:id {isDefault: true}`, `DELETE /addresses/:id`)
- [ ] `POST /api/orders` with `Idempotency-Key`: the pending-order saga, and the reconciler
- [ ] `GET /api/orders` and `GET /api/orders/:orderNumber`; returns (`GET /returns`, `GET /returns/eligible`,
  `POST /returns`); the public `POST /track` with its rate limits (10 per IP per 15 minutes, 5 failures per order
  number)
- [ ] `POST /demo-orders`, mounted only when `DEMO_ORDERS_ENABLED=true`
- [ ] Admin, with `requireAdmin` mounted once: `GET /admin/orders`, `GET /admin/orders/:orderNumber`,
  `POST /admin/orders/:orderNumber/status` (cancel releases stock), `GET /admin/returns`,
  `POST /admin/returns/:id/status`, and `GET /admin/stats`
- [ ] Two-user ownership tests for every `:id` and `:orderNumber` route, `POST /returns` and `POST /cart/merge`
- [ ] `GET /readyz`, `trust proxy` set to `uniquelocal`, and `CATALOG_INTERNAL_URL`, `INTERNAL_API_TOKEN` and
  `DEMO_ORDERS_ENABLED` in the env schema
- [ ] `openapi.json` committed; CI with a Postgres service container, `drizzle-kit check`, and no new files from
  `drizzle-kit generate`
- [ ] Docker smoke: the image migrates an empty database under `--memory=128m` and `GET /readyz` answers 200; the
  service's README no longer says "Skeleton"

#### B4: web-kit 0.2.0 (Platform)

- [ ] `src/api/client.ts` (`catalogFetch`, `serviceFetch`), `src/api/catalog.ts` and `src/api/orders.ts`, with
  zod-validated responses; `CATALOG_INTERNAL_URL` and `ORDER_INTERNAL_URL` required in production
- [ ] The `server/*` stores call the services. The guest cart stays in the `cart` cookie, priced by
  `POST /api/orders/cart/price`
- [ ] `createZoneProxy` merges a signed-in shopper's `cart` cookie through `POST /api/orders/cart/merge`
- [ ] Types: `Order.id` is the order number, `OrderItem` gains `id`, and `OrderStatus` gains `"cancelled"` everywhere
  it's mapped (labels, tones, progress, `OrderCard`). Return reason slugs and return status labels are defined once
- [ ] `CheckoutState` gains `checkoutId`, which `parseCheckout` keeps; `firstIncompleteStep` treats a checkout without
  one as payment-incomplete
- [ ] `getShellData` returns `commerceUnavailable`; cart writes never fall back to the cookie when auth-service is down
- [ ] Product data leaves the runtime modules, and pure helpers (`discountPercent`, `shortName`) move to a data-free
  module. `commerce/taxonomy.ts` stays. The PDP's active department comes from a client context
- [ ] The live API check (`test/live-api.test.ts` with `WEB_KIT_LIVE_API=1`) passes against merged B2 and B3
- [ ] The nextshop-infra pull request with [contracts.md](../contracts.md) §4 and §5 (and §3 if B1b hasn't merged
  yet) and [screens.md](../screens.md) merged
- [ ] Zone deploys disabled (by the account owner) before the merge; released as 0.2.0; `bump-kit` run; pins
  committed on the zones' B5 branches

#### B5: zones (Frontend)

- [ ] storefront: listings, search and the PDP on the APIs ("No longer available" for archived products); the home
  page's "Popular right now" uses `sort=reviews&pageSize=8`; the wishlist toggle requires sign-in; track calls
  `POST /api/orders/track`
- [ ] checkout: `/cart` and the review page show "Only N left", "Out of stock" and "No longer available".
  `savePayment` creates the `checkoutId`. Review renders `GET /api/orders/cart`, posts `expectedTotalCents` and
  disables "Place order" when `canCheckout` is false. `placeOrder` sends `Idempotency-Key` and maps failures to
  `?error=stock|unavailable|price|busy`. `saveForLater` requires sign-in
- [ ] account: orders with `pageSize=48`, cancelled orders, returns with their status, the return form value
  `<orderNumber>:<orderItemId>`, and addresses with delete and set-default
- [ ] admin: product create and edit (name, brand, leaf category, price, compareAt, status, colours; rating and reviews
  read-only), stock adjustment by delta, order detail with only the allowed transitions, `/admin/returns` with a nav
  entry, real overview numbers, and the "read-only" note removed
- [ ] Each zone's env schema and `.env.example` gain `CATALOG_INTERNAL_URL` and `ORDER_INTERNAL_URL`

#### B6: e2e (Frontend)

- [ ] Specs for: the guest-cart merge on sign-in, the cart across sessions, stock (low, out, reservation), placing an
  order (including a replay with the same key), admin transitions (cancel restocks), returns, two-user ownership, and
  the taxonomy check (`GET /api/catalog/departments` matches `commerce/taxonomy.ts`)
- [ ] `seedCheckoutCookies` writes a `checkoutId`, and tests take order numbers from `POST /api/orders/demo-orders`
  instead of 1001
- [ ] The full suite is green locally, and in one run of the new `e2e.yml` workflow (`workflow_dispatch`,
  `branch=feat/b5-zones`), as execution-plan.md sets out
- [ ] A production subset: read-only checks plus one golden-path order by an allowlisted account, which an admin then
  cancels

#### B7: AWS rollout (Platform with the account owner)

Every step here is run by the account owner, or approved by them one step at a time ([deployment.md](deployment.md)).

- [ ] Zone deploys disabled before the first B4/B5 merge (done during B4)
- [ ] `internal-api-token` created (`aws/cloudshell-secrets.sh` in CloudShell), the `deploy/` changes (B1b) merged,
  sync-host run, the env keys checked in its log, and stack-deploy run for the `InstanceType` change
- [ ] catalog-service: deploys enabled (`node scripts/set-repo-vars.mjs --only catalog-service --phase2`) and deployed;
  the seed migration ran; `/api/catalog/healthz` and `GET /api/catalog/products` answer
- [ ] order-service: deploys enabled and deployed; `/api/orders/healthz` answers
- [ ] Cut-over window, announced in advance: the zone image tags recorded from `/srv/nextshop/images.env`, the four
  zone PRs merged, zone deploys re-enabled and all four deployed together, then smoke and the production e2e subset.
  On a failure, all four roll back to the recorded tags
- [ ] The step 6 pull request: new smoke checks (the services' health paths, `GET /api/catalog/products/1` answers
  200, `GET /api/catalog/admin/products` and `GET /api/orders/admin/orders` answer 401, and
  `POST /api/catalog/internal/...` answers 404), the services' health tests in `e2e/tests/routing.spec.ts` no longer
  skipped on non-local runs, and the compose `phase2` profile retired
- [ ] After e2e, `docker stats` shows every container under its cap, with `OOMKilled=false`
- [ ] Docs updated, as listed under [Definition of done](#definition-of-done)

## Kickoff prompt

Paste this into Claude Code, started at the workspace root. Change the `Phase:` line for a later phase, or for a
parallel one: B2 and B3 run at the same time in separate sessions, normally on different developers' machines.

```text
You are implementing the NextShop backend from the approved design in docs/backend/. This folder is the workspace
root and the nextshop-infra repo; every folder under packages/, zones/ and services/ is its own git repo with its own
remote, CI and lockfile. The machine runs Windows: Git Bash and PowerShell both work, and docs/local-dev.md lists the
quirks (Postgres on 127.0.0.1:55432, LF line endings).

Phase: B1

1. Read docs/backend/README.md in full, then docs/contracts.md, then the phase's section of
   docs/backend/execution-plan.md and the other docs the README lists for this phase.
2. Run `npm run status` and `npm run pull`. Check the phase's "Starts when" condition in the README's phase table.
   If it isn't met, or a repo has local changes you didn't make, stop and tell me.
3. Implement only this phase, only in the repos it names, exactly as the docs say, using their exact names for
   tables, columns, statuses, error codes, env vars and paths. The design is approved: don't redesign it, rename
   things or add features. If the code makes part of it impossible or unclear, stop and ask.
4. Follow the README's "Working rules": one branch per repo per task, named as in execution-plan.md's "How work
   lands" table (feat/<phase>-<topic>, the same name in every repo the task touches), a kit's version changes only in
   its release commit, lock-sync after any dependency change, api.md is frozen after B1, zone deploys stay off until
   the cut-over window, and nothing touches AWS, deploys or repo variables without me.
5. For every workspace you touched, run lint, typecheck, test and build (`npm run <script> -w <folder>`), plus the
   phase's extra checks from the README's "Checks" table. Fix what fails; never skip, weaken or delete a test to get
   green. Before a slow step (a full test run, e2e, a release), tell me roughly how long it will take.
6. Commit in small steps with clear messages. Push the branch and open one pull request per repo per task with
   `gh pr create` (draft PRs for the B5 zones): title "<phase>: <summary>", body with what changed, the checks you ran
   and their results, and links to this phase's PRs in the other repos. Never merge a pull request. Don't push to
   main, except a kit's release commit and tag when I tell you to release.
7. Stop at every gate in the README's "Gates: when to stop and report" list and at the end of the phase. Stop any dev
   servers you started, then report: each repo's branch and PR link, the checks and their results, which acceptance
   criteria are met and which aren't, new dependencies, and open questions. Then wait for me.
```

## Working rules

### Repos, branches and pull requests

- The workspace root is nextshop-infra, and each folder under `packages/`, `zones/` and `services/` is a separate repo
  (the root `.gitignore` leaves them out). Run git inside the folder you changed, or with `git -C <folder>` from the
  root; a plain `git status` at the root only ever shows nextshop-infra.
- Run `npm run pull` before you start; it fast-forwards every clean repo. Run `npm run status` before you push; it
  shows every repo's branch, commits to push or pull, and uncommitted changes.
- One branch and one pull request per repo per task, with the same branch name in every repo the task touches
  (`feat/b3-place-order`). A phase is one task unless execution-plan.md splits it. Link a task's pull requests to each
  other.
- Start from the latest `main` (`git switch main && git pull`, then `git switch -c <branch>`), and rebase onto
  `origin/main` before you open or update a pull request.
- A teammate reviews and squash-merges. Nobody merges their own pull request, and the implementing session merges
  none. GitHub can't enforce who merges (branch protection could require a teammate's approval, but it isn't
  switched on), so it's a team rule ([local-dev.md](../local-dev.md#working-as-a-team)).
- Open the B5 zone pull requests as drafts (`gh pr create --draft`); GitHub refuses to merge a draft, so none can land
  before the cut-over window.
- auth-service is out of scope, apart from the deliberate service-kit bump described under
  [Releasing a kit](#releasing-a-kit).
- Never commit `.env` files, tokens or `dist/`.

### Checks

Run these for every workspace you touched before you push. Each repo's CI runs the same on a clean clone, against the
published kits.

| Repo | Checks |
|---|---|
| service-kit, web-kit | `npm run lint -w packages/<kit>`, then `typecheck`, `test` and `build` the same way |
| catalog-service, order-service | The same four with `-w services/<service>` (the tests need Postgres: `npm run gateway:up`). `npm exec -w services/<service> -- drizzle-kit check`. After a schema change, `npm run db:generate -w services/<service>` and commit the SQL together with `migrations/meta/`. `openapi.json` up to date (its test fails when it's stale) |
| storefront, checkout, account, admin | The same four with `-w zones/<zone>` |
| nextshop-infra | `node scripts/check-routes.mjs` (after `npm run build:kits`) when routes change. When you touch `deploy/`, `dev/` or `aws/`, the shellcheck, `caddy validate` and `docker compose config` steps from `.github/workflows/ci.yml`; CI runs those plus cfn-lint and actionlint on the pull request |
| e2e | `npm run e2e` with `npm run dev` running ([e2e/README.md](../../e2e/README.md)) |

`npm run lint`, `typecheck`, `test` and `build` without `-w` run every workspace.

### Dependencies and lockfiles

- Add a dependency from the workspace root, pinned exactly like every existing one:
  `npm install --save-exact <package>@<version> -w <folder>`. Never run `npm install` inside a nested folder.
- Then run `npm run lock-sync -- --only <repo>` and commit `package.json` and `package-lock.json` together. The root
  lockfile isn't committed, so without lock-sync the repo's own lockfile goes stale and its CI's `npm ci` fails.
- List every new dependency in your phase report.

### Releasing a kit

A kit's version changes only in its release commit, and the consumers move to the new version straight after: the
workspace links `packages/<kit>` into the apps only while the kit's version matches their exact pins
([runbooks.md](../runbooks.md#release-a-kit-and-roll-it-out)). Release only after the kit's pull request is merged,
and only when the platform owner says so.

```sh
# In the kit's folder, on an up-to-date main
cd packages/service-kit
git switch main && git pull
npm version 0.2.0 --workspaces=false      # bumps package.json and package-lock.json, commits, tags v0.2.0
git push --follow-tags                    # release.yml checks the tag, tests and publishes to GitHub Packages
gh run list -R dmitra088/nextshop-service-kit --workflow release.yml --limit 1 --json status,conclusion
# repeat until it shows "status":"completed" and "conclusion":"success"

# Back at the workspace root
cd ../..
node scripts/bump-kit.mjs service-kit 0.2.0 --dry-run
node scripts/bump-kit.mjs service-kit 0.2.0     # exact pin in every consumer, then lock-sync for them
npm install                                     # NODE_AUTH_TOKEN set; relinks the local kit
```

Then commit each consumer's `package.json` and `package-lock.json` on its phase branch:

- **service-kit 0.2.0**: catalog-service and order-service, on their B2 and B3 branches. bump-kit also edits
  auth-service. Discard that (`git -C services/auth-service restore package.json package-lock.json`) unless the
  platform owner decides to ship it as its own pull request; auth-service keeps its Better Auth migrate, and merging it
  deploys auth-service.
- **web-kit 0.2.0**: the four zones, on their B5 branches. Never on a zone's `main` before the cut-over window.

### The API freeze and the other docs

- [api.md](api.md) freezes when B1 is released. After that it changes only with the agreement of every phase owner the
  change affects, in a nextshop-infra pull request that merges before the code that depends on it. The implementing
  session never changes it on its own; it stops and asks.
- The other docs here follow contracts.md's rule: if the code has to differ from them, fix the doc in the same change,
  as a nextshop-infra pull request next to the code pull requests.
- [contracts.md](../contracts.md) stays binding for everything it covers. When a phase adds an env var, a cookie field
  or a web-kit subpath, update the matching section in the same change.

### Deploys and AWS

- **Zone deploys.** Before the first B4 or B5 merge, the account owner turns the four zones' deploys off with
  `node scripts/set-repo-vars.mjs --only storefront,checkout,account,admin --disable`. (`--only` arrives with B1b;
  without it, `--disable` alone turns off all five deployable repos, auth-service included.) They stay off until the
  cut-over window. Unrelated zone changes can still merge; they ship with the cut-over.
- **Service deploys.** catalog-service and order-service deploys stay off until B7 enables them, so merging B2 or B3
  deploys nothing.
- **`deploy/` changes.** A push to nextshop-infra's `main` that touches `deploy/**` runs sync-host on the production
  host, so a person merges those pull requests, at a time that suits the rollout.
- **AWS.** Never run a rollout step without the account owner: CloudShell scripts, `set-repo-vars.mjs`, sync-host,
  stack-deploy, dispatching or re-running a deploy workflow, or anything on the host (`deploy.sh`, `backup.sh`,
  `restore.sh`). The session prepares the exact commands, explains them, and waits.

### Gates: when to stop and report

The implementing session stops, reports and waits at each of these:

1. **A phase's pull requests are open and green.** People review and merge.
2. **Before a kit release.** The kit's pull request has to be merged and the platform owner has to say go.
3. **A change to api.md after B1**, or a design doc that doesn't fit the code.
4. **A missing prerequisite**, or a test that can't be made to pass without weakening it.
5. **Any rollout or deploy step** (see [Deploys and AWS](#deploys-and-aws)). The account owner runs it or approves it
   one step at a time.
6. **Anything destructive beyond the session's own branches**: deleting the dev database volume (`down -v` also wipes
   `auth_db` and every local account), force-pushing a shared branch, or rewriting `main`.

A report lists, per repo: the branch and pull request link, the checks run and their results, the acceptance criteria
met and not met, new dependencies, and open questions.

## Local setup for backend work

Start from a workspace that already runs (the
[README quick start](../../README.md#quick-start-windows-powershell-or-git-bash) and [local-dev.md](../local-dev.md)).
Then:

```sh
npm run pull      # every repo up to date (fast-forward only)
npm run status    # branches and uncommitted changes in all eleven repos
npm run dev       # builds the kits, starts Caddy and Postgres in Docker, runs the seven apps and the kits in watch mode
```

- **Postgres** is the dev container on `127.0.0.1:55432`, not 5432
  ([local-dev.md](../local-dev.md#postgres-is-on-12700155432-not-5432)). `catalog_db` and `order_db` already exist,
  owned by `catalog_user` and `order_user`: `dev/postgres/initdb/01-init.sh` created them on the volume's first start.
  There's nothing to create by hand, and each service's env schema already defaults `DATABASE_URL` to its database
  ([contracts.md §3](../contracts.md#3-environment-variables)).
- **Migrations** run when each service starts. After B2, the first start creates and seeds `catalog_db` (products
  1–72); after B3, it creates `order_db`'s tables. `npm run db:migrate` applies them without starting the services.
- **Mock data.** `npm run db:mock` fills an empty `order_db` with ten mock shoppers' orders, returns, carts, wishlists
  and addresses, and `catalog_db` with the matching stock reservations. `npm run db:mock -- --reset` replaces it, and
  `npm run db:mock -- --reset --user you@example.com` also gives an account you signed up yourself its own data
  ([database.md](database.md#local-mock-data)).
- **Env files.** Once B2 and B3 have added the new keys to their `.env.example` files:

  ```sh
  cp services/catalog-service/.env.example services/catalog-service/.env
  cp services/order-service/.env.example services/order-service/.env
  node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"   # a 43-character token
  ```

  | File | Set |
  |---|---|
  | `services/catalog-service/.env` | `INTERNAL_API_TOKEN=<the token>` |
  | `services/order-service/.env` | `INTERNAL_API_TOKEN=<the same token>`, `CATALOG_INTERNAL_URL=http://localhost:4001`, `DEMO_ORDERS_ENABLED=true` |

  Only `DEMO_ORDERS_ENABLED=true` is needed: outside production both services fall back to the same built-in
  development token, and order-service's `CATALOG_INTERNAL_URL` to `http://localhost:4001`. A token you set must be
  the same in both files. The zones need no `.env`: outside production, `CATALOG_INTERNAL_URL` and
  `ORDER_INTERNAL_URL` fall back to `http://localhost:4001` and `http://localhost:4002`.
- **Quick checks**, with `npm run dev` up:

  ```sh
  curl -s http://localhost:4001/readyz                              # catalog-service and catalog_db
  curl -s http://localhost:4002/readyz                              # order-service and order_db
  curl -s "http://localhost:3000/api/catalog/products?pageSize=2"   # through the gateway
  curl -s -o /dev/null -w "%{http_code}\n" http://localhost:3000/api/catalog/internal/stock/reservations/x   # 404
  ```

- **API docs:** http://localhost:3000/api/docs is Swagger UI for all three services, with Try it out
  ([local-dev.md](../local-dev.md#api-docs)).

- **A psql shell:** `docker compose -f dev/compose.yml exec postgres psql -U catalog_user catalog_db` (or
  `-U order_user order_db`). A desktop client (pgAdmin, DBeaver) connects to host `127.0.0.1`, port `55432`, with the
  dev roles from `dev/postgres/initdb/01-init.sh` (`catalog_user` / `catalog_dev_password`, `order_user` /
  `order_dev_password`).
- **Reset one database** while you iterate on migrations. This keeps `auth_db` and your accounts, unlike
  `docker compose -f dev/compose.yml down -v`, which wipes all three. Afterwards run `npm run db:migrate` (after B2
  and B3, restarting `npm run dev` also migrates), and `npm run db:mock` if you want the mock data back.

  ```sh
  docker compose -f dev/compose.yml exec postgres psql -U postgres \
    -c "DROP DATABASE IF EXISTS order_db WITH (FORCE)" \
    -c "CREATE DATABASE order_db OWNER order_user" \
    -c "REVOKE ALL ON DATABASE order_db FROM PUBLIC"
  ```

- **Demo orders.** Signed in as a customer at http://localhost:3000, run this in the browser console. It creates a
  delivered and an in-transit order for you and returns their order numbers.

  ```js
  await fetch("/api/orders/demo-orders", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  }).then((r) => r.json());
  ```

- **Accounts.** Register two customers at http://localhost:3000/register (the ownership checks need a second user) and
  create an admin with `npm run admin:create -- --email admin@example.com --name "Shop Admin"`. The e2e suite reads
  accounts from its `E2E_*` variables ([e2e/README.md](../../e2e/README.md)).

## Definition of done

The backend is done when all of these hold:

- [ ] Every box in B1 to B7 is ticked and every pull request is merged.
- [ ] service-kit 0.2.0 and web-kit 0.2.0 are published, and catalog-service, order-service and the four zones pin
  them exactly. auth-service is either unchanged or bumped in its own deliberate pull request.
- [ ] catalog-service and order-service run in production with `DEPLOY_ENABLED=true`; their health paths report the
  deployed SHA, and their compose healthchecks pass on `/readyz`.
- [ ] Every endpoint in api.md behaves as specified, and each service's committed `openapi.json` matches its zod
  schemas (CI checks it).
- [ ] The migrations, including the catalog seed, are committed; `drizzle-kit check` passes; both services migrate at
  startup under the advisory lock.
- [ ] The zones run on the APIs: no product data in web-kit's runtime modules, the `wishlist` and `orders` cookies are
  no longer read, and the `cart` cookie exists only for guests and merges on sign-in.
- [ ] Every row of integration.md's coverage table is implemented: the 13 Server Actions, every page and layout data
  read, the shell, and the client imports.
- [ ] Two-user ownership tests pass for every by-id route; `/api/catalog/internal/...` answers 404 through the
  gateway; a logged `DrizzleQueryError` contains no query params.
- [ ] The e2e suite is green locally and in CI. After the cut-over, smoke and the production subset passed, and an
  admin cancelled the golden-path test order.
- [ ] Smoke includes the new checks: the services' health paths, `GET /api/catalog/products/1` = 200, the catalog and
  order admin APIs = 401, internal = 404.
- [ ] `docker stats` on the host shows every container under its cap, with `OOMKilled=false`.
- [ ] The docs match the code: [contracts.md](../contracts.md) §3 (new variables), §4 (web-kit 0.2.0's subpaths) and §5
  (`checkoutId`, and which Phase 1 cookies are no longer read); [env-matrix.md](../env-matrix.md);
  [architecture.md](../architecture.md#phase-2); [runbooks.md](../runbooks.md) (token rotation, memory table);
  [deploy.md](../deploy.md); and the two services' READMEs no longer say "Skeleton".

## Related docs

- [../contracts.md](../contracts.md): the binding rules for every repo (routes, env vars, cookies, auth, CI)
- [../architecture.md](../architecture.md): how the zones, the gateway, CloudFront and sessions fit together
- [../local-dev.md](../local-dev.md): the workspace on Windows, team workflow, working on the kits
- [../deploy.md](../deploy.md): the base AWS deploy that B7 builds on, plus rollback
- [../runbooks.md](../runbooks.md): kit releases, pausing deploys, memory, secrets, restores
- [../env-matrix.md](../env-matrix.md): every variable per app and environment
- [../../e2e/README.md](../../e2e/README.md): the Playwright suite
