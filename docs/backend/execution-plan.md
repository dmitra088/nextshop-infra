# Backend execution plan

The build plan for the NextShop backend, phase by phase: B1 to B7, plus B1b for the infra work. For each phase it gives
the goal, the repos it touches, the tasks in order, the tests to write, acceptance criteria that name the test or
command proving them, the gate, an estimate, and how its pull requests and releases land. It also sets the CI changes
for the services, the testing strategy, the risk register and the definition of done.

Read [README.md](README.md) first. Its decisions, kickoff prompt, [working rules](README.md#working-rules) and
[stop-and-report gates](README.md#gates-when-to-stop-and-report) apply to every phase here. The other files say what to
build:

| File | Binding for |
|---|---|
| [api.md](api.md) | Endpoints, request and response schemas, status and error codes, middleware order, headers, caching |
| [database.md](database.md) | Tables, constraints, indexes, transition tables, `migrate()`, the seed migration, demo data |
| [integration.md](integration.md) | web-kit 0.2.0 and the four zones, file by file, and the coverage table |
| [deployment.md](deployment.md) | Infra changes, memory, the rollout runbook (steps 0 to 6), production e2e policy, rollback |

If this plan and one of them disagree, that file wins on behaviour, schemas and names, and this plan wins on order,
gates and tests. Fix the file that's wrong in a nextshop-infra pull request next to the code pull request.

Estimates are ideal developer-days (d) for someone who knows the workspace.

## Phases at a glance

| Phase | Goal | Repos | Owner | Starts when | Gate | Estimate |
|---|---|---|---|---|---|---|
| [B1](#b1-service-kit-020) | service-kit 0.2.0: error mapping, PII-safe logs, `migrate()`, `internalAuth()`, `serviceClient()`, pagination, `readinessRouter()`, rate limiter | service-kit | Platform | Now | Tests green, PR merged, 0.2.0 published, catalog-service and order-service pinned; api.md frozen | 4 d |
| [B1b](#b1b-infrastructure) | Host and tooling ready for the services: secret, render-env, heap, `/readyz`, t4g.medium, `set-repo-vars --only` | nextshop-infra | Platform | Right after B1 | Infra CI green; merged (in B7 step 2 once AWS is live, so the token exists first) | 1.5 d |
| [B2](#b2-catalog-service) | catalog-service: schema, migrations and seed, public reads with parity, admin and stock delta, reserve/release | catalog-service | Catalog | service-kit 0.2.0 published | CI green with a Postgres service container; all B2 PRs merged | 8 d |
| [B3](#b3-order-service) | order-service: cart, wishlist, addresses, place-order saga and reconciler, orders, transitions, returns, track, admin, stats, demo orders | order-service | Orders | service-kit 0.2.0 published | CI green with a Postgres service container; all B3 PRs merged | 14 d |
| [B4](#b4-web-kit-020) | web-kit 0.2.0: API clients, stores, proxy merge, order types, `checkoutId`, shell resilience | web-kit; nextshop-infra for contracts.md and screens.md | Platform | api.md frozen | Tests green, zone deploys off before the merge, PR merged, live API check green, 0.2.0 published, zone branches pinned | 9 d |
| [B5](#b5-zones) | The zones on the APIs, plus the new account and admin screens | storefront, checkout, account, admin | Frontend | B4 under way | Four draft PRs, web-kit 0.2.0 pinned, CI green; merged only in the cut-over window | 14 d |
| [B6](#b6-end-to-end-tests) | e2e for the new journeys, a CI workflow, the `@prod` subset | nextshop-infra (`e2e/`, `e2e.yml`) | Frontend | B2 to B5 run locally | Full suite green locally (plus one green `e2e.yml` run before the cut-over) | 6 d |
| [B7](#b7-aws-rollout) | Services live, then the zones cut over together; smoke, memory, docs | nextshop-infra, GitHub, AWS | Platform with the account owner | Base AWS deploy done; B1b, B2, B3 merged (services); B5, B6 done (cut-over) | Smoke and the production e2e subset green, memory check passed, docs updated | 2 d |

Total: 58.5 d. With four developers the cut-over lands in about week 6. The critical path is B1 → B3 → the web-kit
release → the B5 pins → B6 → B7, and B3 is the longest phase.

## Order and parallel work

The README's [order diagram and phase table](README.md#order) decide when a phase may start and pass its gate. In
practice:

- **B1 first.** api.md freezes when service-kit 0.2.0 is released; after that it changes only as the README's
  [API freeze](README.md#the-api-freeze-and-the-other-docs) rule says.
- **B2 and B3 in parallel**, from the release. order-service's tests run against a catalog stub built from api.md, so
  B3 never waits for B2. Trying a real order locally needs both.
- **B1b alongside B2 and B3.** Its pull request is ready early, but merging it starts sync-host, so once the base AWS
  deploy is live it merges in B7 step 2, after step 1 has created the token ([deployment.md](deployment.md)). While
  sync-host's constants are still empty its runs skip, and merging early is harmless. Until it merges, run
  `set-repo-vars.mjs --only` from a checkout of `feat/b1b-infra`.
- **B4 alongside B2 and B3**, from the freeze. The web-kit release waits until B2 and B3 are merged and the
  [live API check](#b4-web-kit-020) passes against them locally. A mismatch found later ships as 0.2.1 the same way.
- **B5: the four zones in parallel**, against the local web-kit while its version is still 0.1.0 (the workspace links
  it). After the release, bump-kit pins 0.2.0 on the zone branches and their CI turns green. The PRs stay drafts until
  the cut-over window.
- **B6** is written alongside B5 and goes green once B2 to B5 run together.
- **B7** deploys the services once B1b, B2 and B3 are merged (steps 1 to 4). The zone cut-over (step 5) waits for B5
  and B6.

**One terminal, working alone:** B1 → B1b → B2 → B3 → B4 → B5 (storefront, checkout, account, admin) → B6 → B7, and
it stops at each of the README's [gates](README.md#gates-when-to-stop-and-report).

## Team split and calendar

The README's [roles](README.md#roles) give each phase an owner. Once an owner's own phases are merged, they take the
work listed under "then", because the frontend role (B5 plus B6, 20 d) is the heaviest.

| Week | Platform: B1, B1b, B4, B7 | Catalog: B2 | Orders: B3 | Frontend: B5, B6 |
|---|---|---|---|---|
| 1 | B1, released about day 4; B1b | Review B1; from the release: the seed generator, schema and migrations | Review B1; from the release: schema, migrations, catalog stub | Review B1; map integration.md's coverage table to endpoints |
| 2 | B4: clients, stores, order types, `checkoutId` | Seed and parity fixture; public reads; parity tests | Cart, wishlist, addresses | storefront and checkout against the local web-kit |
| 3 | B4: proxy merge, shell, live API check; draft `e2e.yml` | Admin, stock delta, reserve/release; B2 merged. Then: the admin zone's product and stock screens | Place-order saga, reconciler, order reads, demo orders | account; admin orders and returns screens |
| 4 | Release web-kit 0.2.0 once B3 merges; pin the zone branches; finish `e2e.yml` | Then: B6 stock, taxonomy and services specs | Transitions, returns, track, admin, stats, ownership tests; B3 merged | Zone PRs green on 0.2.0; B6 merge, checkout and returns specs |
| 5 | B7 steps 1 to 4: the services go live | B6 with frontend | Fix what B5 and B6 find | B6 green locally and in `e2e.yml` |
| 6 | B7 steps 5 and 6: cut-over window, smoke, production subset, memory, docs | Standby for the window | Standby for the window | Standby for the window |

If B3 slips, the orders developer keeps the saga, reconciler and ownership tests, and the catalog developer takes
B3's admin list and stats endpoints.

## How work lands

The README's working rules cover branches, reviews, checks, dependencies, kit releases and deploys. This plan adds the
branch and pull request split per phase. Each pull request carries its own tests and passes CI on its own, and a
teammate merges each one before the next slice's pull request opens against `main`. A task that touches two repos uses
the same branch name in both.

| Phase | Repos | Branches, in merge order |
|---|---|---|
| B1 | service-kit | `feat/b1-service-kit` |
| B1b | nextshop-infra | `feat/b1b-infra` |
| B2 | catalog-service | `feat/b2-catalog-schema`, `feat/b2-catalog-reads`, `feat/b2-catalog-admin-stock` |
| B3 | order-service | `feat/b3-orders-schema`, `feat/b3-cart`, `feat/b3-place-order`, `feat/b3-returns-admin` |
| B4 | web-kit; nextshop-infra (contracts.md, screens.md) | `feat/b4-web-kit` |
| B5 | storefront, checkout, account, admin | `feat/b5-zones` in all four (draft pull requests) |
| B6 | nextshop-infra | `feat/b6-e2e` |
| B7 | nextshop-infra | `feat/b7-post-cutover` (deployment.md step 6) |

No new runtime dependency is expected in any phase: Drizzle, zod 4 (with its built-in `z.toJSONSchema`), pg, pino and
Node's `crypto` cover everything. If one turns out to be unavoidable, follow the README's
[dependency rule](README.md#dependencies-and-lockfiles) and list it in the phase report.

## CI for the services

catalog-service and order-service replace their `.github/workflows/ci.yml` job with this one. It keeps the existing
triggers, permissions, concurrency, `paths-ignore` and the 15-minute timeout, and adds a Postgres 17 service container,
the migration check from database.md and the openapi snapshot check from api.md:

```yaml
jobs:
  check:
    name: Lint, typecheck, migrations, test, build
    runs-on: ubuntu-24.04
    timeout-minutes: 15
    services:
      postgres:
        image: postgres:17-alpine
        env:
          POSTGRES_PASSWORD: postgres
        ports:
          - 5432:5432
        options: >-
          --health-cmd "pg_isready -U postgres -d postgres"
          --health-interval 5s
          --health-timeout 3s
          --health-retries 20
    env:
      TEST_DATABASE_ADMIN_URL: postgres://postgres:postgres@localhost:5432/postgres
    steps:
      - uses: actions/checkout@v7

      - uses: actions/setup-node@v7
        with:
          node-version: 24
          cache: npm
          registry-url: https://npm.pkg.github.com
          scope: "@dmitra088"

      # @dmitra088/nextshop-service-kit comes from GitHub Packages (Manage Actions access: Read).
      - run: npm ci
        env:
          NODE_AUTH_TOKEN: ${{ secrets.GITHUB_TOKEN }}

      - run: npm run lint
      - run: npm run typecheck
      # drizzle-kit reads only the schema and migrations/meta; neither command connects to a database. generate exits 0
      # even when it fails (a rename question it can't ask without a terminal, a schema that doesn't load), so the step
      # also requires its success message.
      - name: Migrations match the schema
        run: |
          npx drizzle-kit check
          out=$(npx drizzle-kit generate 2>&1) || { printf '%s\n' "$out"; exit 1; }
          printf '%s\n' "$out"
          if ! grep -q "No schema changes, nothing to migrate" <<<"$out" || [ -n "$(git status --porcelain -- migrations)" ]; then
            git status --porcelain -- migrations
            echo "::error::the migrations don't match src/db/schema.ts: run npm run db:generate in a terminal (it may ask about renames) and commit the migration"
            exit 1
          fi
      # Includes test/openapi.test.ts, which fails when the generated document differs from openapi.json.
      - run: npm test
      - run: npm run build
```

- `drizzle-kit check` and `drizzle-kit generate` read only the schema and `migrations/meta/`; neither connects to a
  database.
- `test/openapi.test.ts` generates the document from the routes' zod schemas and fails when it differs from the
  committed `openapi.json`. `UPDATE_OPENAPI=1 npm test` (Git Bash) rewrites the file; commit it with the change.
- service-kit's `ci.yml` and `release.yml` get the same `services.postgres` block and `TEST_DATABASE_ADMIN_URL`, but
  no migration or openapi step. `release.yml` reruns the tests before publishing, and `test/migrate.test.ts` needs a
  database.
- The Postgres container adds about a minute per run. CI still runs only on pull requests and manual dispatch. While
  the repos are public, Actions minutes are free; a repo made private again would draw on GitHub Free's included usage
  ([runbooks.md](../runbooks.md#github-actions-minutes)).

## Testing strategy

### Layers

| Layer | What it covers | Where it lives | When it runs |
|---|---|---|---|
| Unit | Pure logic: query parsing, sort mapping, money and tax, the merge rule, transition tables, return eligibility, error mapping, the limiter, pagination | `test/*.test.ts` in each repo | `npm test`; every pull request |
| Integration | HTTP → Express → Drizzle → Postgres 17, with the real migrations and the seed | catalog-service, order-service, and service-kit's `migrate()` | `npm test` with Postgres: the dev container locally, the service container in CI |
| Two-user ownership | Every `:id` and `:orderNumber` route, `POST /returns`, `POST /cart/merge` | order-service `test/ownership.test.ts`; `e2e/tests/ownership.spec.ts` | Every B3 pull request; e2e |
| Saga failure injection | Catalog timeouts, 5xx and 409s, late successes, a crash between steps, concurrent duplicates, release retries | order-service `test/saga-failures.test.ts` and `test/reconciler.test.ts`; catalog-service `test/reservations.test.ts` | Every pull request |
| Parity | Listings, the home page's popular list, department and refine counts, compared with web-kit 0.1.0 | catalog-service `test/parity.test.ts` | Every pull request |
| Contract | Each service's `openapi.json`; zod validation of every response in web-kit; web-kit's live API check; the taxonomy check | Services, web-kit, e2e | Every pull request; the live check before the web-kit release; e2e |
| End to end | Shopper and admin journeys through the gateway | nextshop-infra `e2e/` | Locally; `e2e.yml` on demand; the `@prod` subset after the cut-over |

### Test databases

Integration tests run against real Postgres 17, never a mock, and each test run gets its own throwaway databases:

- **Admin connection.** `TEST_DATABASE_ADMIN_URL` defaults to the dev container,
  `postgres://postgres:postgres@127.0.0.1:55432/postgres`, so `npm run gateway:up` is all a developer needs. CI sets
  `postgres://postgres:postgres@localhost:5432/postgres`. When Postgres can't be reached, the setup fails with a message
  that says to run `npm run gateway:up`; it never skips the tests.
- **A template per run.** `test/support/global-setup.ts` (vitest `globalSetup`) creates the role `<service>_test`
  (LOGIN, not a superuser) if it's missing and creates `<service>_test_<runId>_tpl` owned by that role. It migrates the
  template through the same `migrate(fn, options)` call as `src/index.ts`, so the Drizzle migrator and the seed run
  exactly as in production. Then it closes its connections.
- **A clone per test file.** `test/support/db.ts` exports `freshDatabase()`, which runs
  `CREATE DATABASE <service>_test_<runId>_<n> TEMPLATE <service>_test_<runId>_tpl` and returns
  `{ url, pool, db, drop }`. Files are isolated from each other and vitest can run them in parallel. Within a file,
  tests use unique user ids or reset the tables they touch.
- **As in production.** The app under test connects as the non-superuser role that owns the database, like
  `catalog_user` and `order_user` in production, so missing privileges show up in tests.
- **Teardown** drops every `<service>_test_<runId>_%` database with `DROP DATABASE … WITH (FORCE)`. A crashed run can
  leave some behind in the dev container; they're harmless, and dropping them by hand clears them.

### Stubs, time and logs

- **auth-service stub** (`test/support/auth-stub.ts`, both services): an in-process HTTP server answering
  `GET /api/auth/get-session` for fixed cookies, `better-auth.session_token=user-a`, `user-b` and `admin`. Users A and B
  have role `user` and 32-character ids; the admin has role `admin`. Any other cookie gets `null`. It's the pattern
  order-service's skeleton test already uses.
- **catalog-service stub** (`test/support/catalog-stub.ts`, order-service): an in-process server for
  `GET /api/catalog/products/batch` (products the test controls: price, status, stock, colours) and the two
  `/internal/stock/reservations/:orderId` routes. Each order id gets a scripted outcome: `ok`, `out_of_stock`,
  `price_changed`, `unavailable`, `reservation_released`, `status500` or `hang`. The stub stores outcomes per order id,
  as the real service does, so retry tests behave realistically, and it records every call with its headers.
- **Time.** Tests move rows in time with SQL (`UPDATE orders SET placed_at = now() - interval '6 minutes' …`) instead
  of faking clocks. The reconciler exports `reconcileOnce()` so tests run one pass directly. `serviceClient` timeouts
  are injected (200 ms in tests).
- **Logs.** Tests pass a `destination` stream to `createLogger` (added in B1) and assert on the captured JSON lines.

## B1: service-kit 0.2.0

**Goal.** Ship the shared plumbing both new services depend on as `@dmitra088/nextshop-service-kit` 0.2.0, then pin
catalog-service and order-service to it. auth-service stays on 0.1.0.

| Repos | Owner | Starts when | Gate | Estimate |
|---|---|---|---|---|
| `packages/service-kit`; afterwards the pins in catalog-service and order-service | Platform | Now | Tests green, PR merged, 0.2.0 published, pins committed on the first B2 and B3 branches; api.md frozen | 4 d |

Read first: api.md's conventions (errors, logging, pagination, internal routes, readiness, rate limits) and
database.md's "Running migrations at startup" and "Out-of-order guard".

### Tasks

1. **Error mapping** (`src/errors.ts`).
   - `pgErrorOf(error)` returns `{ code, constraint }` for a Postgres error, or `undefined`. It unwraps drizzle-orm
     0.45's `DrizzleQueryError`: an `Error` with string `query` and `params` whose driver error sits on `cause`. Its
     `name` is plain `"Error"`, so detect it by that shape, which also keeps drizzle-orm out of service-kit's
     dependencies.
   - `toAppError(error, byConstraint?)` returns an `AppError` or `undefined`. A constraint named in `byConstraint` maps
     to its own `AppError` (order-service maps `returns_one_open_per_item` to 409 `already_returned` this way).
     Otherwise 23505 becomes 409 `conflict`; 23503 and 23514 become 422 `constraint_violation`; 40P01, 40001, 55P03
     and 57014 become 503 `db_busy`; anything else gives `undefined`. The message is generic, and the original error
     stays on `cause` for the log. Postgres message, detail and hint text never reach a response body.
   - `errorHandler` runs `toAppError` on every error that isn't an `AppError`; what's still unmapped is the generic 500
     `internal_error`.
2. **Logging** (`src/logger.ts`).
   - An `err` serializer: for a `DrizzleQueryError` it logs the type, `Failed query: <sql>`, the SQLSTATE and the
     constraint, never `params`, and does the same for a nested `cause`. Other errors keep pino's standard serializer.
   - The redact paths gain `req.headers["x-internal-token"]` and `headers["x-internal-token"]`.
   - `isHealthCheck` also matches `/readyz`, so compose's readiness polls every 10 s stay out of the logs.
   - `createLogger(service, { level, destination })`: the new optional `destination` stream lets tests capture lines.
3. **`maskEmail(email)`** (`src/mask.ts`), moved from auth-service's `src/allowlist.ts` with the same outputs:
   `priya@example.com` gives `pr***@example.com`, `undefined` gives `(none)`, `not-an-email` gives `***`. auth-service
   keeps its own copy until its separate bump.
4. **`migrate(fn, options)` and `migrateOrExit(fn, options)`** (`src/migrate.ts`), exactly as database.md's
   [Running migrations at startup](database.md#running-migrations-at-startup) specifies, generalised from
   auth-service's `src/db/migrate.ts`:
   - `MigrateOptions` is `{ pool, logger, migrationsFolder, lockName, connectTimeoutMs?, lockTimeoutMs? }` (defaults
     30 000 and 60 000 ms), and `fn` is `() => Promise<void>`. service-kit gets no Drizzle dependency: the services
     pass Drizzle's migrator as `fn`.
   - It waits for Postgres (`SELECT 1`, retrying the transient codes auth-service already lists), then takes
     `pg_try_advisory_lock(hashtextextended(lockName, 0))` on a dedicated client from the pool, polled every 500 ms.
     The lock names are `nextshop:catalog-service:migrations` and `nextshop:order-service:migrations`.
   - The out-of-order guard reads `<migrationsFolder>/meta/_journal.json` and, if it exists,
     `drizzle.__drizzle_migrations`, whose `created_at` holds each applied entry's `when`. An unapplied entry whose
     `when` is at or below the newest applied one would be skipped silently by Drizzle, so `migrate()` throws instead,
     naming every such tag, and never calls `fn`. Applied entries missing from the journal are fine: that's an image
     rollback.
   - It calls `fn()`, which runs Drizzle's migrator through the service's own Drizzle instance on another pooled
     connection while the dedicated client keeps holding the lock. Then it unlocks and destroys the dedicated client
     with `release(true)`. `migrateOrExit` logs `fatal` and exits 1 when `migrate` throws.
5. **`internalAuth({ token })`** (`src/internal-auth.ts`). It compares `sha256(X-Internal-Token)` with `sha256(token)`
   using `crypto.timingSafeEqual`; a missing or wrong header gets 401 `internal_unauthorized` and a warn log line
   without the token. With no token configured, or one shorter than 32 characters, it rejects every request: it fails
   closed. The services' env schemas refuse to start in production without a token of at least 32 characters.
6. **`serviceClient({ baseUrl, internalToken, timeoutMs = 3000, fetch })`** (`src/service-client.ts`): JSON calls from
   one service to another, with a per-call timeout override, `redirect: "manual"`, and the caller's request id
   (`req.id` from `httpLogger`) forwarded as `X-Request-Id`. It sends `X-Internal-Token` only when the path starts with
   `/internal/` and never sends `Cookie`. It resolves `{ status, body }` for 2xx to 4xx answers and throws
   `ServiceUnavailableError` (exported; the same meaning as the class web-kit 0.2.0 adds,
   [integration.md](integration.md)) on a network error, a timeout or a 5xx.
7. **Pagination** (`src/pagination.ts`):
   - `pageQuery(maxPageSize: 48 | 200)` returns the zod fields `page` (default 1) and `pageSize` (default 12, at most
     `maxPageSize`) to spread into a route's query schema, as api.md shows; an out-of-range `pageSize` is a 400;
   - `paginate({ total, page, pageSize })` returns `{ page, pageCount, offset, limit }`, with
     `pageCount = max(1, ceil(total / pageSize))` and `page` clamped to `pageCount`;
   - the type `Page<T> = { items: T[]; total: number; page: number; pageCount: number }`.
8. **`readinessRouter({ service, sha, pool, timeoutMs = 2000 })`** (`src/readiness.ts`): `GET /readyz` only. It races
   `SELECT 1` against the timeout and answers 200 `{"ok":true,"service":"<service>","sha":"<sha>"}` or 503 with
   `"ok":false`, with `Cache-Control: no-store`. Services mount it at the app root, never under `/api`.
9. **Rate limiter** (`src/rate-limit.ts`):
   - `createRateLimiter({ limit, windowMs, maxKeys = 10_000 })` returns `hit(key)` (gives
     `{ limited, retryAfterSeconds }`), `isLimited(key)` (doesn't count) and `reset(key)`.
   - It keeps a fixed window per key in a `Map`, evicts the oldest key when the map is full, and sweeps expired keys
     every 60 s on an unref'd timer.
   - `rateLimit(limiter, keyOf)`, the Express adapter, answers 429 `rate_limited` with `Retry-After`.
10. **Exports and docs.** `src/index.ts` exports all of the above, and the README's API table and usage example cover
    them.
11. **CI.** Add the Postgres service container and `TEST_DATABASE_ADMIN_URL` to `ci.yml` and `release.yml`
    ([CI for the services](#ci-for-the-services)).

### Tests and acceptance

| Test | Must show |
|---|---|
| `test/to-app-error.test.ts` | A `DrizzleQueryError`-shaped error whose `cause.code` is 23505 maps to 409 `conflict`; 23503 and 23514 map to 422 `constraint_violation`; each of 40P01, 40001, 55P03 and 57014 maps to 503 `db_busy`; a `byConstraint` entry wins over the generic 409; an unknown SQLSTATE gives `undefined` and, through `errorHandler`, 500 `internal_error`. No body contains the Postgres message, detail or params |
| `test/logger.test.ts` | A logged `DrizzleQueryError` whose params hold an email and a phone number produces a line with `Failed query: <sql>` and neither value; an `x-internal-token` header is logged as `[redacted]`; `/readyz` requests aren't logged |
| `test/mask.test.ts` | The same cases as auth-service's `maskEmail` tests in `test/allowlist.test.ts` |
| `test/migrate.test.ts` (real Postgres) | Two concurrent `migrate()` calls never run `fn` at the same time: the second waits for the lock and calls `fn` only after the first has finished; an unapplied journal entry older than the newest applied one makes `migrate()` reject with that tag in the message, without calling `fn`; an applied entry missing from the journal is accepted; an unreachable database fails after `connectTimeoutMs`; the dedicated client is destroyed, not returned to the pool |
| `test/internal-auth.test.ts` | A missing header, a wrong token of the same length and one of a different length all get 401 `internal_unauthorized`; the right token calls `next()`; with no token configured, or a 31-character one, every request gets 401 |
| `test/service-client.test.ts` | `X-Internal-Token` reaches `/internal/*` paths only; no request carries `Cookie`; `X-Request-Id` is forwarded; a hang past the timeout and a 502 both throw `ServiceUnavailableError`; a 409 resolves with its status and body |
| `test/pagination.test.ts` | Defaults 1 and 12; `pageSize` 49 fails `pageQuery(48)` and 200 passes `pageQuery(200)`; page 99 of 3 clamps to 3; zero rows give `pageCount` 1 |
| `test/readiness.test.ts` | 200 with `ok`, `service` and `sha` and `Cache-Control: no-store`; 503 when the query rejects, and when it takes longer than 2 s (fake timers); only `/readyz` answers |
| `test/rate-limit.test.ts` | With 10 per 15 minutes, the 11th `hit` is limited with a positive `retryAfterSeconds`; `isLimited` doesn't count; keys expire after the window; the map never holds more than `maxKeys` |
| Existing tests | `errors.test.ts`, `auth-guards.test.ts` and the rest still pass, with `errors.test.ts` extended for the new `errorHandler` mapping |

B1 is accepted when every row passes and:

- `npm run lint`, `typecheck`, `test` and `build` pass with `-w packages/service-kit` and the dev Postgres up, and the
  pull request's CI (with the Postgres service container) is green.
- The release is out: the `release.yml` run for `v0.2.0` is green, and `node scripts/bump-kit.mjs service-kit 0.2.0
  --dry-run` reports the version as published.
- `services/catalog-service/package.json` and `services/order-service/package.json` pin `"0.2.0"` with lock-synced
  lockfiles, committed as the first commit of `feat/b2-catalog-schema` and `feat/b3-orders-schema`.
- auth-service still pins 0.1.0: `git -C services/auth-service status --porcelain` prints nothing.

### PR and release

1. `feat/b1-service-kit` in service-kit, one pull request. A teammate merges it when CI is green.
2. Release 0.2.0 exactly as the README's [Releasing a kit](README.md#releasing-a-kit) says, after the platform owner's
   go.
3. From the root: `node scripts/bump-kit.mjs service-kit 0.2.0`, then
   `git -C services/auth-service restore package.json package-lock.json` (auth-service's bump is deliberate and
   separate; see [Follow-ups](#follow-ups)), then `npm install`.
4. Commit each service's `package.json` and `package-lock.json` on its first B2 or B3 branch.
5. Tell the catalog, orders and frontend owners that api.md is frozen.

**Done when** every acceptance item holds and 0.2.0 is on GitHub Packages.

## B1b: infrastructure

**Goal.** Get the host configuration and the repo tooling ready, so each service can deploy as soon as its phase
passes.

| Repos | Owner | Starts when | Gate | Estimate |
|---|---|---|---|---|
| nextshop-infra: `aws/`, `deploy/`, `scripts/`, `docs/` | Platform | Right after B1 | Infra CI green; merged by a person (in B7 step 2 once AWS is live) | 1.5 d |

Read first: deployment.md's "Infra changes" (it has the exact code for each file) and "Memory budget".

### Tasks

1. **`aws/cloudshell-secrets.sh`**: generate `internal-api-token` with `openssl rand -hex 32` (64 characters), after
   `order-db-password`, with deployment.md's description and replacement warning, and list it in the header comment.
   It becomes the SecureString `/nextshop/prod/internal-api-token`.
2. **`deploy/bin/render-env.sh`**, as deployment.md's snippet:
   - every zone gets `CATALOG_INTERNAL_URL=http://catalog-service:4000` and
     `ORDER_INTERNAL_URL=http://order-service:4000`;
   - catalog-service gets `INTERNAL_API_TOKEN=$(param internal-api-token)`;
   - order-service gets `CATALOG_INTERNAL_URL` (before `DATABASE_URL`) and `INTERNAL_API_TOKEN`;
   - the token is never `require`d: `write_env` leaves out an empty value, and render-env logs
     `warning: internal-api-token is missing or under 32 characters; catalog-service and order-service won't start`;
   - `DEMO_ORDERS_ENABLED` is never written.
3. **`deploy/compose.yml`**, the `x-phase2-service` anchor: `NODE_OPTIONS: --max-old-space-size=80` (was 96) and a
   healthcheck on `http://127.0.0.1:4000/readyz`. The header comment's memory line becomes 1664 MiB, plus 2 × 128m for
   the services, 1920 MiB in all.
4. **`aws/stack.yaml`**: `InstanceType` `AllowedValues: [t4g.small, t4g.medium, t3.small]`, with deployment.md's
   description of t4g.medium as the paid fallback.
5. **`scripts/set-repo-vars.mjs`**: `--only <repo,...>`, narrowing the candidate set (deployable repos, plus the phase2
   repos with `--phase2`) through `selectRepos()` from `scripts/lib/common.mjs`. A name outside the set is a usage
   error (exit 2) listing the allowed names, so `--only catalog-service` without `--phase2` fails. The "first deploy
   order" hint prints only without `--only`. Update the usage text and the row in `scripts/README.md`.
6. **Docs, in the same pull request**:
   - [contracts.md §3](../contracts.md#3-environment-variables): `CATALOG_INTERNAL_URL` and `ORDER_INTERNAL_URL` for the
     zones; `INTERNAL_API_TOKEN` for both services; `CATALOG_INTERNAL_URL` and `DEMO_ORDERS_ENABLED` for order-service.
   - [env-matrix.md](../env-matrix.md): the same rows, `NODE_OPTIONS` 80 for the two services, and the SSM row for
     `internal-api-token`.
   - [deploy.md](../deploy.md): §3 mentions `internal-api-token`, §7 mentions `--only`.
   - [runbooks.md](../runbooks.md): "Check memory" (heap 80), "Check health" (the service paths) and "Pause deploys"
     (`--phase2`, `--only`).

### Tests and acceptance

| Check | Must show |
|---|---|
| nextshop-infra CI on the pull request | cfn-lint, shellcheck (including `render-env.sh` and `cloudshell-secrets.sh`), `caddy validate`, `docker compose … --profile phase2 config --quiet`, actionlint and the routes contract all pass |
| `node scripts/set-repo-vars.mjs --only catalog-service --phase2 --dry-run` | Exactly one command: `gh variable set DEPLOY_ENABLED --body true --repo dmitra088/nextshop-catalog-service` |
| `node scripts/set-repo-vars.mjs --only storefront,checkout,account,admin --disable --dry-run` | Four commands with `--body false`, none for auth-service |
| `node scripts/set-repo-vars.mjs --only catalog-service --dry-run` | Exit code 2 and the allowed names |
| `node scripts/set-repo-vars.mjs --only nope --dry-run` | Exit code 2 and the allowed names |
| `docker compose -p nextshop --project-directory deploy -f deploy/compose.yml --env-file <images.env> --profile phase2 config` (the CI invocation, without `--quiet`) | catalog-service and order-service show `--max-old-space-size=80`, a 128m memory limit and a healthcheck on `/readyz` |
| B7 step 2, on the host | render-env's lines match deployment.md's expected output: both URLs in every zone file, `catalog-service.env: PUBLIC_URL AUTH_INTERNAL_URL DATABASE_URL INTERNAL_API_TOKEN`, `order-service.env: PUBLIC_URL AUTH_INTERNAL_URL CATALOG_INTERNAL_URL DATABASE_URL INTERNAL_API_TOKEN`, and no token warning |

### PR and release

One pull request, `feat/b1b-infra`. Once the base AWS deploy is live, a person merges it in B7 step 2, right after
step 1 has created the token, because the merge starts sync-host. Before that (sync-host's constants still empty) it
can merge as soon as it's green. The template change reaches AWS when someone runs stack-deploy (B7 step 2); it
changes no resource.

**Done when** every row passes except the last, which B7 step 2 proves.

## B2: catalog-service

**Goal.** `catalog_db` with the seeded catalog; public catalog reads that match Phase 1 exactly; admin product and stock
management; and the internal reservation API that order-service calls.

| Repos | Owner | Starts when | Gate | Estimate |
|---|---|---|---|---|
| `services/catalog-service` | Catalog | service-kit 0.2.0 published | CI green with a Postgres service container on each B2 PR; all three merged | 8 d |

Read first: api.md's middleware order, catalog endpoints and internal reservation API; database.md's `catalog_db`,
"Shipping migrations in the image", "Running migrations at startup" and "The catalog seed migration".

### Tasks

**Slice 1, `feat/b2-catalog-schema`: schema, migrations, seed, startup.**

1. The service-kit 0.2.0 pin from B1 is the branch's first commit. Add the [CI changes](#ci-for-the-services) and
   `test/support/` ([Test databases](#test-databases)).
2. **Env** (`src/config/env.ts`): `INTERNAL_API_TOKEN`, at least 32 characters, required in production. Outside
   production both services fall back to the same built-in development token (api.md), and a `.env` value overrides
   it ([README local setup](README.md#local-setup-for-backend-work)); `.env.example` documents the line.
3. **App shell** (`src/app.ts`), in api.md's middleware order: `app.set("trust proxy", "uniquelocal")`, `httpLogger`,
   the unchanged `healthRouter`, `readinessRouter({ service: "catalog-service", sha, pool })`, the `private, no-store`
   middleware, the JSON and same-origin guards, then the routers, `notFoundHandler` and `errorHandler`.
4. **Schema** (`src/db/schema.ts`): replace the draft `products` table (text id, `path` array, `colours` jsonb) with
   database.md's `departments`, `categories`, `products` (identity `id`), `product_colours`, `stock_reservations`,
   `stock_reservation_items` and the view `product_search`, with database.md's constraint names. Statuses are text
   with CHECK constraints.
5. **Migrations**: `npm run db:generate -w services/catalog-service -- --name=init` writes `migrations/0000_init.sql`
   and `migrations/meta/`. Delete `migrations/.gitkeep`, and read the SQL against database.md (constraint names,
   `UNIQUE NULLS NOT DISTINCT`, indexes, the view).
6. **Seed migration and parity fixture**, exactly as database.md's
   [catalog seed migration](database.md#the-catalog-seed-migration) specifies. Write
   `services/catalog-service/scripts/generate-seed.mjs`: plain Node ESM, no dependencies, kept out of the image. It
   loads `commerce/taxonomy.js` and `commerce/catalog.js` (the data and `productsUnder`), plus
   `commerce/catalog-query.js` for the parity fixture (`runCatalogQuery`, `searchCatalog`), from the **published**
   web-kit 0.1.0 (`WEB_KIT_DIR`), never from the workspace copy, which loses its product data in B4. It writes two
   files:
   - the seed SQL into `migrations/0001_seed-catalog.sql`: the fixed-id tables with `OVERRIDING SYSTEM VALUE`, then a
     `setval` per identity table, and database.md's stock values;
   - the parity fixture `test/fixtures/catalog-parity.json`, built with web-kit 0.1.0's own `runCatalogQuery`,
     `searchCatalog` and `productsUnder`. It holds:
     - at least 40 listing fixtures, each a `CatalogQuery`, its scope (`path` slugs or none) and the expected `ids` in
       order, `total`, `page`, `pageCount` and type counts (counts of the product's `path[2]`, its subcategory, over
       `result.base`). They cover every sort with and without `q`; `headphone` and `headphones`; a multi-term `q`;
       `q=s`; `q=_` and `q=%`; a `q` that matches nothing; `path` at all three depths; several `type` values;
       fractional `min` and `max`; `rating`; `deals`; combinations; page 2; and a page past the end;
     - the popular list (the 8 most-reviewed products, as the home page sorts them: storefront's `app/(shop)/page.tsx`
       does `[...products].sort((a, b) => b.reviews - a.reviews).slice(0, 8)`; web-kit has no function for it);
     - the department, category and subcategory counts (`productsUnder`), and the refine counts per department for at
       least 5 queries (`searchCatalog`).

   Run it once from the workspace root with database.md's commands (Git Bash, `NODE_AUTH_TOKEN` set), and commit both
   outputs and the script:

   ```sh
   npm exec -w services/catalog-service -- drizzle-kit generate --custom --name=seed-catalog
   tmp=$(mktemp -d)
   npm install --prefix "$tmp" --userconfig=.npmrc --no-save --no-package-lock --omit=peer --ignore-scripts \
     @dmitra088/nextshop-web-kit@0.1.0
   WEB_KIT_DIR="$tmp/node_modules/@dmitra088/nextshop-web-kit" node services/catalog-service/scripts/generate-seed.mjs
   ```

   `0001_seed-catalog.sql` and the script are already committed (the seed half of this step is done). When you extend
   the script with the parity fixture, skip the `drizzle-kit generate --custom` line: it would append an empty
   `0002_seed-catalog`, and the script refuses to run with two seed migrations. It leaves the identical seed untouched.

7. **Startup** (`src/index.ts`), as database.md's
   [Running migrations at startup](database.md#running-migrations-at-startup) shows: `migrationsFolder` from
   `fileURLToPath(new URL("../migrations", import.meta.url))`, then
   `await migrateOrExit(() => runDrizzleMigrations(db, { migrationsFolder }), { pool, logger, migrationsFolder,
   lockName: "nextshop:catalog-service:migrations" })` before `listen`. In the Dockerfile's runtime stage, add
   `COPY migrations ./migrations`.
8. **Tests in this slice**: `test/migrations.test.ts`, `test/readiness.test.ts`, `test/env.test.ts`, and a first
   `test/openapi.test.ts`. Update `test/app.test.ts`: drop the 501 case, keep health, guards and the JSON 404.

**Slice 2, `feat/b2-catalog-reads`: public reads.**

9. Replace the skeleton `modules/products` with `modules/products` (list, batch, detail), `modules/taxonomy`
   (departments) and `modules/search` (refine), keeping the layering routes → controller → service → repository. Each
   module exports its route definitions (method, path, guard, zod schemas, responses by status), and both the router
   and `test/openapi.test.ts` read them, so `openapi.json` can't miss a route.
10. **`GET /api/catalog/products`**, as api.md specifies. Compared with the skeleton, `types` becomes a repeated `type`,
    `min` and `max` are cents, and `pageSize` (`pageQuery(48)`) and the API-only `reviews` sort are new. Every term of
    `q` must match the `product_search` text with `strpos`, or with a trailing "s" removed. ORDER BY follows api.md's
    table and ends in `id`. A count query runs first, then `paginate` clamps the page. `facets.types` counts the base
    set (every filter except `type`) within the `path` scope. Only active products are listed.
11. **`GET /products/batch?ids=`** is registered before **`GET /products/:id`**. Express 5 has no inline regex, so the
    handler checks that the id is digits. Detail returns active and archived products with their status; a draft or
    unknown id gets 404 `not_found`. Batch flags archived products.
12. **`GET /departments`** (active-product counts at all three levels) and **`GET /search/refine?q=`** (per-department
    counts filtered by `q` only).
13. Public reads overwrite the app-wide `private, no-store` with `public, max-age=30, stale-while-revalidate=60` just
    before sending a 200.
14. Tests in this slice: `test/parity.test.ts`, `test/products.test.ts`, `test/departments.test.ts`, the openapi
    snapshot.

**Slice 3, `feat/b2-catalog-admin-stock`: admin, stock, internal.**

15. **Admin router** at `/api/catalog/admin`, whose first line is `router.use(requireAdmin({ authInternalUrl }))`:
    - `GET /admin/products` (`pageQuery(200)`) and `POST /admin/products` (201; a new product gets id 73 or higher);
    - `GET` and `PATCH /admin/products/:id`, where PATCH rejects `stock` and replaces the colours as a set;
    - `POST /admin/products/:id/stock {delta, note?}`:
      `UPDATE products SET stock = stock + $delta WHERE id = $id AND stock + $delta >= 0 RETURNING stock`. It answers
      200 `{id, stock}`, 409 `out_of_stock` with the current `stock` when the result would go negative, and 404 for an
      unknown id;
    - `GET /admin/stats`.
16. **Internal router** at the app root: `app.use("/internal", internalAuth({ token: env.INTERNAL_API_TOKEN }),
    internalRouter)`, never under `/api/catalog`.
    - `PUT /internal/stock/reservations/:orderId` follows api.md's five steps in one transaction: the header first
      (an existing `reserved` header returns its stored lines, a `released` one gets 409 `reservation_released`), then
      quantities summed per product, `SELECT … ORDER BY id FOR UPDATE`, the checks in api.md's order (409
      `unavailable`, then `price_changed`, then `out_of_stock` with `available`), the decrements, and the items.
    - `POST /internal/stock/reservations/:orderId/release` is idempotent: `reserved → released` restocks exactly once,
      a missing header becomes a `released` tombstone, and an already released reservation answers 200.
    - Reserve, release and the admin stock delta retry once on 40P01 or 40001 before answering 503 `db_busy`.
17. README: replace "Skeleton — Phase 2" and the Phase 2 checklist with the real description, the test setup
    (`TEST_DATABASE_ADMIN_URL`, `npm run gateway:up`) and a pointer to api.md.

### Tests and acceptance

| Test | Must show |
|---|---|
| `test/migrations.test.ts` | A database migrated from empty has 72 products with ids 1–72, 12 departments and 59 categories; a product inserted without an id gets 73; `product_search` returns 72 rows; a second `migrate()` changes nothing |
| `test/parity.test.ts` | For every listing fixture in `test/fixtures/catalog-parity.json` (40 or more), `GET /api/catalog/products` returns the same ids in the same order, and the same `total`, `page`, `pageCount` and `facets.types`, as web-kit 0.1.0's `runCatalogQuery`. `sort=reviews&pageSize=8` returns the popular list, and `GET /departments` and `GET /search/refine` match the fixture's counts |
| `test/products.test.ts` | An archived product answers 200 with status `archived`; a draft and an unknown id get 404 `not_found`; `/products/batch?ids=1,2` isn't routed to `/products/:id`; batch flags archived ids; out-of-range pages clamp; `pageSize=49` gets 400 `validation_failed`; a 200 from a public read carries `Cache-Control: public, max-age=30, stale-while-revalidate=60` and an error from one carries `private, no-store` |
| `test/departments.test.ts` | Archived and draft products aren't counted at any level |
| `test/admin-products.test.ts` | No session gets 401 `unauthorized` and a customer gets 403 `forbidden` on every `/admin` route; responses are `private, no-store`; PATCH with `stock` gets 400 `validation_failed`; a `path` that isn't an existing leaf (`["electronics", "audio"]`, or an unknown slug) gets 400 `validation_failed` with an issue on `path` and no Postgres text in the body; a `compareAtCents` at or below the price is refused and leaves the row unchanged; a new product gets id 73 |
| `test/admin-stock.test.ts` | 20 concurrent deltas of −1 on stock 10 leave stock 0, with exactly 10 answers of 200 and 10 of 409 `out_of_stock`; a delta for an unknown id gets 404 |
| `test/reservations.test.ts` | Two concurrent reservations for the last unit: one 200, one 409 `out_of_stock` with `available`. Repeating a PUT returns the stored lines without decrementing again; releasing twice restocks once; a release before any reserve leaves a tombstone and a later PUT gets 409 `reservation_released`; a stale `unitPriceCents` gets 409 `price_changed`; an archived product gets 409 `unavailable`; two orders locking the same products in opposite order both finish, with no `db_busy` |
| `test/internal-routes.test.ts` | `/internal/*` without `X-Internal-Token`, or with a wrong one, gets 401 `internal_unauthorized`; `PUT /api/catalog/internal/stock/reservations/<uuid>` with a valid token gets 404 `not_found`; internal responses are `private, no-store` |
| `test/readiness.test.ts` | `GET /readyz` answers 200 with `"service":"catalog-service"`; with the pool pointed at a closed port it answers 503 within 2.5 s; `GET /api/catalog/readyz` answers 404 |
| `test/env.test.ts` | In production, a missing `INTERNAL_API_TOKEN` and a 31-character one both fail validation; outside production the built-in default applies |
| `test/openapi.test.ts` | `openapi.json` matches the zod schemas; no path in it is under `/internal`, `/readyz` or the root `/healthz` |
| `test/app.test.ts` | Health paths, JSON-only writes, same-origin writes and the JSON 404 behave as before |

B2 is accepted when every row passes and:

- `npm run lint`, `typecheck`, `test` and `build` pass with `-w services/catalog-service` and the dev Postgres up, and
  each B2 pull request's CI is green.
- `npm exec -w services/catalog-service -- drizzle-kit check` passes, and the CI step "Migrations match the schema"
  finds no change.
- **Docker smoke** (local, for each pull request that touches the Dockerfile or `migrations/`): build the image with
  `docker build --secret id=npm_token,env=NODE_AUTH_TOKEN --build-arg GIT_SHA=local -t catalog-service:local .` and
  run it with `--memory=128m -e NODE_OPTIONS=--max-old-space-size=80 -e NODE_ENV=production` and the production env
  against an empty database. It migrates and seeds, `GET /readyz` answers 200, and
  `GET /api/catalog/products?pageSize=1` reports `"total":72`. Create the database in the dev container
  (`docker compose -f dev/compose.yml exec postgres createdb -U postgres -O catalog_user catalog_smoke`), reach it from
  the container at `host.docker.internal:55432`, and drop it afterwards.

### PR and release

Three catalog-service pull requests in the order above. A teammate merges each one when it's green. Merging deploys
nothing: catalog-service's `DEPLOY_ENABLED` stays unset until B7 (`gh variable list -R
dmitra088/nextshop-catalog-service`).

**Done when** every acceptance item holds and every B2 pull request is merged.

## B3: order-service

**Goal.** `order_db` and every order-service endpoint in api.md: the cart, wishlist and addresses; place-order as a
pending-order saga with a reconciler; orders and their transitions; returns; guest tracking; admin and stats; and
demo orders for dev and CI. Ownership is enforced and tested for every by-id route.

| Repos | Owner | Starts when | Gate | Estimate |
|---|---|---|---|---|
| `services/order-service` | Orders | service-kit 0.2.0 published | CI green with a Postgres service container on each B3 PR; all four merged | 14 d |

Read first: api.md's ownership rule, idempotency, service-to-service calls, order endpoints, the place-order saga and
the reconciler; database.md's `order_db`, transition tables and demo data.

### Tasks

**Slice 1, `feat/b3-orders-schema`: schema, migrations, startup, catalog client.**

1. The service-kit 0.2.0 pin from B1 is the branch's first commit. Add the [CI changes](#ci-for-the-services) and
   `test/support/` (databases, the auth stub, the catalog stub).
2. **Env** (`src/config/env.ts`), as api.md's configuration table says:
   - `CATALOG_INTERNAL_URL`: an http(s) URL, `http://localhost:4001` outside production, required in production;
   - `INTERNAL_API_TOKEN`: as in catalog-service, with the same built-in development token;
   - `DEMO_ORDERS_ENABLED`: `true` or `false`, default `false`.

   `.env.example` documents all three, with `DEMO_ORDERS_ENABLED=true`.
3. **App shell** (`src/app.ts`), in api.md's middleware order. After the guards come the admin router
   (`/api/orders/admin`, first line `router.use(requireAdmin({ authInternalUrl }))`), the public router (`/api/orders`:
   `POST /cart/price`, `POST /track`), the demo-orders route when enabled, and the user router (`/api/orders`, first
   line `router.use(requireUser(...))`). In the user router, `/:orderNumber` is registered last and its handler checks
   that the value is digits, so it never shadows `/cart`, `/wishlist`, `/addresses` or `/returns`.
4. **Schema** (`src/db/schema.ts`): replace the draft (the `order_status` pgEnum, text order ids, a jsonb `ship_to`)
   with database.md's tables and sequences:
   - `cart_items` (primary key `(user_id, product_id, colour)`, `colour NOT NULL DEFAULT ''`), `wishlist_items`,
     `addresses`, `orders`, `order_items`, `order_events`, `returns` and `return_events`;
   - `order_number_seq` (start 1002) and `return_number_seq` (start 1001);
   - text-plus-CHECK statuses, the money CHECK, the status and timestamp CHECKs, the partial unique indexes (one
     default address per user, `returns_one_open_per_item`), `UNIQUE (user_id, idempotency_key)` and the
     case-insensitive address key, with database.md's constraint names.
5. **Migrations**: `npm run db:generate -w services/order-service -- --name=init`. Delete `migrations/.gitkeep` and
   read the SQL against database.md.
6. **Startup**: `migrateOrExit(() => runDrizzleMigrations(db, { migrationsFolder }), { pool, logger,
   migrationsFolder, lockName: "nextshop:order-service:migrations" })` as in catalog-service, then `listen`, then the
   reconciler; `onShutdown`'s cleanup stops the reconciler before `pool.end()`. In the Dockerfile, add
   `COPY migrations ./migrations`.
7. **Catalog client** (`src/clients/catalog.ts`) on `serviceClient({ baseUrl: CATALOG_INTERNAL_URL, internalToken:
   INTERNAL_API_TOKEN })`, with api.md's timeouts:
   - `priceProducts(ids)`: `GET /api/catalog/products/batch`, 3 s;
   - `reserve(orderId, lines)`: `PUT /internal/stock/reservations/:orderId`, 5 s;
   - `release(orderId)`: `POST /internal/stock/reservations/:orderId/release`, 5 s.

**Slice 2, `feat/b3-cart`: cart, wishlist, addresses.**

8. **Cart**: `GET /cart`, `POST /cart/items`, `PUT /cart/items`, `POST /cart/merge`, and the public `POST /cart/price`
   (at most 50 lines), following api.md:
   - Lines are keyed by `(productId, colour)`, and `''` in the database is an absent colour in the API.
   - Adding uses `ON CONFLICT … DO UPDATE SET qty = LEAST(10, cart_items.qty + EXCLUDED.qty)`, and a missing colour
     becomes the product's first colour, chosen on the server. A single-line add answers 409 `line_max_qty` or 409
     `cart_full`. `PUT` with qty 0 deletes the line.
   - Merge sets `qty = min(10, max(account, guest))` per line, keeps the account lines' order, appends guest-only lines
     up to 50, and returns unknown or inactive products in `dropped[]`.
   - Availability is `in_stock`, `low_stock` (stock ≤ 5), `out_of_stock` or `unavailable`. Blocked lines are flagged,
     left out of the totals and make `canCheckout` false. `taxCents = Math.round(subtotalCents * 8 / 100)`.
9. **Wishlist**: `GET /wishlist`; `PUT` and `DELETE /wishlist/:productId`, both idempotent; 409 `wishlist_full` at 100.
10. **Addresses**: `GET /addresses` lists the default first, then by `last_used_at` descending.
    `PATCH /addresses/:id {isDefault: true}` clears the old default and sets the new one in one transaction, with both
    statements `WHERE user_id = $me`. `DELETE /addresses/:id`. Nothing but place-order creates addresses.
11. The ownership cases for these routes go into `test/ownership.test.ts` now.

**Slice 3, `feat/b3-place-order`: the saga, the reconciler, order reads, demo orders.**

12. **`POST /api/orders`** with `Idempotency-Key`, following api.md's saga:
    - Look up `(user_id, idempotency_key)`: a placed order returns 200 with the same body; a pending one resumes at the
      reservation.
    - Price the caller's own cart with `priceProducts`: 409 `unavailable` for a blocked line, 409 `price_changed` when
      the total differs from `expectedTotalCents`.
    - Insert the order as `pending`, with its items and totals, in one transaction, taking the number from
      `order_number_seq`. A 23505 on `(user_id, idempotency_key)` is a concurrent duplicate: re-read and resume, never
      a 409 to the client.
    - Call `reserve`. No `order_db` transaction stays open across the call.
    - On 2xx, one transaction (retried once on 40P01 or 40001) moves the order to `processing`
      (`WHERE status = 'pending'`), writes the event, deletes the ordered `(product_id, colour)` cart lines and upserts
      the ship-to address; a user's first address becomes the default. The answer is 201 with the order.
    - On a 409, set `failed` with `idempotency_key = NULL` and `stock_release_pending = true`
      (`WHERE status = 'pending'`), call `release` (clearing the flag on 2xx), and answer the catalog's code
      (`reservation_released` answers 503 `busy`). On a timeout or 5xx, leave the order pending and answer 503 `busy`.
    - `user_id` and `email` come from the session only. The estimated delivery is the placed date plus 5 days.
13. **Reconciler** (`src/modules/orders/reconciler.ts`): `reconcileOnce()` and `startReconciler({ intervalMs: 60_000,
    staleAfterMs: 300_000 })`, which runs once at startup and then every 60 s, never two passes at once, on an unref'd
    timer, as api.md's reconciler section specifies. Pending orders placed more than 5 minutes ago become `failed`
    (key nulled, `stock_release_pending` set, a `failed` event by `system`); then every order with
    `stock_release_pending` gets its release retried, and the flag is cleared on 2xx.
14. **Reads**: `GET /api/orders` (newest first, `pageQuery(48)`) and `GET /api/orders/:orderNumber`
    (`WHERE order_number = $n AND user_id = $me`). Neither ever returns `pending` or `failed` orders.
15. **Demo orders**: `POST /api/orders/demo-orders` (`requireUser`, mounted only when `DEMO_ORDERS_ENABLED` is `true`).
    Through the real insert code, skipping the reservation, it creates database.md's delivered order (placed now minus
    6 days, delivered now minus 2 days) and in-transit order (placed now minus 1 day) for the caller, and answers 201
    with both order numbers.

**Slice 4, `feat/b3-returns-admin`: transitions, returns, track, admin, stats.**

16. **Order transitions**: `POST /api/orders/admin/orders/:orderNumber/status`. One conditional
    `UPDATE … WHERE id = $1 AND status = $from` sets the status and its timestamp and inserts the `order_events` row,
    in one transaction; 0 rows means 409 `invalid_transition`. Cancel (`processing → cancelled`) also sets
    `cancelled_at` and `stock_release_pending`, then calls `release` and clears the flag on 2xx.
17. **Returns**:
    - `GET /returns`, `GET /returns/eligible`, and `POST /returns {orderNumber, orderItemId, reason, refundMethod}`.
    - Eligibility is checked inside the `INSERT … SELECT`: the caller's order, `status = 'delivered'`,
      `delivered_at > now() - interval '30 days'`. An ineligible item gets 409 `not_eligible`, and a 23505 on
      `returns_one_open_per_item` gets 409 `already_returned` (through `toAppError`'s `byConstraint`).
    - `refund_cents = unit_price_cents * qty + Math.round(unit_price_cents * qty * 8 / 100)`. Numbers display as `R` +
      `return_number_seq`. Nothing restocks.
    - `POST /api/orders/admin/returns/:id/status` handles `requested → approved | rejected` and
      `approved → received → refunded`, with timestamps and `return_events`.
18. **Track**: `POST /api/orders/track {orderNumber, email}`, public.
    - A per-IP limiter (10 per 15 minutes) and a per-order-number limiter that counts only failures (5 per 15 minutes),
      both from service-kit.
    - A wrong number and a wrong email get the identical 404.
    - The response holds status, dates and item names only, and the submitted email is never logged, not even masked.
19. **Admin reads**: `GET /admin/orders` (status and `q` filters, `pageQuery(200)`), `GET /admin/orders/:orderNumber`,
    `GET /admin/returns`, `GET /admin/stats`. All of them exclude `pending` and `failed`.
20. README: replace the skeleton text and the Phase 2 checklist, as in B2.

### Tests and acceptance

| Test | Must show |
|---|---|
| `test/ownership.test.ts` | With users A and B: B gets 404 `not_found` for A's order (`GET /api/orders/:orderNumber`), for A's address (`PATCH` and `DELETE /api/orders/addresses/:id`) and for a return on A's order item (`POST /api/orders/returns`). B's `POST /cart/merge`, `PUT /cart/items` and wishlist writes leave A's rows unchanged. B's `GET /api/orders`, `/returns` and `/returns/eligible` never list A's rows. B reusing A's `Idempotency-Key` gets B's own new order. Every `/admin` route answers 403 `forbidden` to B |
| `test/place-order.test.ts` | Happy path: 201 with an `orderNumber` of 1002 or more, the order `processing`, one `order_events` row, the ordered cart lines gone, the ship-to address saved as the default. Replaying the same `Idempotency-Key` answers 200 with an identical body. `expectedTotalCents` off by 1 gets 409 `price_changed` and creates no order; an archived product in the cart gets 409 `unavailable` and creates no order |
| `test/saga-failures.test.ts` (catalog stub) | Reserve `out_of_stock` gives 409 `out_of_stock`, the order `failed` with `idempotency_key` NULL, one release call, and an untouched cart. Reserve `status500` and `hang` give 503 `busy` with the order still pending; a retry with the same key resumes at the reservation and ends `processing`, with one order row and one decrement in the stub. Two concurrent POSTs with one key give one order row and the same `orderNumber` in both answers. Reserve `reservation_released` leaves the order `failed`. The stub saw `X-Internal-Token` on `/internal` calls only, and the caller's `X-Request-Id` on every call |
| `test/reconciler.test.ts` | One `reconcileOnce()` pass moves a pending order placed 6 minutes ago to `failed` (key NULL) and releases it, and leaves a 1-minute-old pending order alone. A cancelled order whose release got a 500 keeps `stock_release_pending = true`, and the flag is cleared after the next successful pass |
| `test/orders-read.test.ts` | Pending and failed orders never appear in `GET /api/orders`, `GET /:orderNumber` (404), the admin list and detail, track, stats or `/returns/eligible`. The list is newest first and honours `pageSize` up to 48 |
| `test/transitions.test.ts` | Every allowed order and return transition sets its timestamp and writes exactly one event, with the right actor; every other pair gets 409 `invalid_transition`; cancelling an order that isn't `processing` gets 409 `invalid_transition` |
| `test/returns.test.ts` | An item delivered 31 days ago gets 409 `not_eligible`; two concurrent returns for one item give one 201 and one 409 `already_returned`; after a rejection the item can be returned again; `refund_cents` follows the formula; the first return number is R1001 |
| `test/cart.test.ts` | Adding to a line at 10 gets 409 `line_max_qty`; a 51st line gets 409 `cart_full`; stock 3 shows `low_stock` with `available: 3`; an archived product or a removed colour shows `unavailable`, is left out of the totals and makes `canCheckout` false; `taxCents` equals `Math.round(subtotalCents * 8 / 100)`; `POST /cart/price` works without a session and refuses 51 lines |
| `test/cart-merge.test.ts` | Merging the same guest lines twice gives the same cart; quantities follow `min(10, max(account, guest))`; account lines keep their order and guest-only lines are appended up to 50; unknown and inactive products come back in `dropped[]` |
| `test/wishlist.test.ts` | The 101st item gets 409 `wishlist_full`; `PUT` twice and `DELETE` twice are both no-op successes |
| `test/addresses.test.ts` | The first address placed becomes the default; set-default moves it in one transaction; the same address in different letter case updates the row instead of adding one |
| `test/track.test.ts` | A wrong number and a wrong email get byte-identical 404 bodies; a hit returns only status, dates and item names; the 11th request from one IP within 15 minutes gets 429 `rate_limited`; the 6th failure for one order number gets 429; the captured log lines never contain the submitted email |
| `test/admin.test.ts` | Every `/admin` route answers 401 without a session and 403 to a customer; the order list filters by status and `q`; stats exclude pending and failed orders |
| `test/demo-orders.test.ts` | A signed-in caller gets 404 when `DEMO_ORDERS_ENABLED` is unset or `false`; when it's `true`, 201 with two orders carrying database.md's dates, and the delivered one is in `/returns/eligible` |
| `test/env.test.ts` | Production without `CATALOG_INTERNAL_URL`, or with an `INTERNAL_API_TOKEN` under 32 characters, fails validation |
| `test/readiness.test.ts`, `test/openapi.test.ts`, `test/app.test.ts` | As in B2: `/readyz` answers 200 and 503, `/api/orders/readyz` 404; `openapi.json` is current; health, guards and the JSON 404 still behave |

B3 is accepted when every row passes and:

- `npm run lint`, `typecheck`, `test` and `build` pass with `-w services/order-service` and the dev Postgres up, and
  each B3 pull request's CI is green.
- `npm exec -w services/order-service -- drizzle-kit check` passes, and the migration step finds no change.
- The Docker smoke from B2, for order-service: the image migrates an empty database under `--memory=128m` and
  `GET /readyz` answers 200.

### PR and release

Four pull requests in the order above, each merged by a teammate when green. Merging deploys nothing until B7.

**Done when** every acceptance item holds and all four pull requests are merged.

## B4: web-kit 0.2.0

**Goal.** web-kit reads and writes through the services instead of mock data and cookies (only the guest cart stays a
cookie), merges guest carts in the zone proxy, and ships as 0.2.0.

| Repos | Owner | Starts when | Gate | Estimate |
|---|---|---|---|---|
| `packages/web-kit`; nextshop-infra for contracts.md and screens.md | Platform | api.md frozen | Tests green; zone deploys off before the merge; PR merged; live API check green against merged B2 and B3; 0.2.0 published; zone B5 branches pinned | 9 d |

Read first: integration.md's principles and "web-kit 0.2.0, file by file", and api.md's response schemas.
integration.md's file table is the task list; the items below are the order to build it in and what must be proven.

### Tasks

1. **Package**: one new `exports` entry, `"./api/*"`. The version moves to 0.2.0 only in the release commit.
2. **`src/api/client.ts`** (server-only):
   - `catalogFetch` sends public catalog GETs to `CATALOG_INTERNAL_URL` with no `Cookie`, `X-Forwarded-For`, `Origin`
     or `X-Request-Id`, and `next: { revalidate: 30 }` without tags;
   - `serviceFetch` handles personal and admin calls to either service: it forwards `Cookie`, `X-Forwarded-For` and an
     incoming `X-Request-Id`, sets `Origin: PUBLIC_URL`, and uses `cache: "no-store"`;
   - the base URLs fall back to `http://localhost:4001` and `http://localhost:4002` outside production and throw in
     production when unset;
   - 4xx answers become `ServiceError` with the envelope's code; 5xx, timeouts, network errors and bodies that fail
     their schema become `ServiceUnavailableError`.
3. **`src/api/catalog.ts` and `src/api/orders.ts`**: one function per endpoint the zones use, each validating its
   response with zod and converting cents to web-kit's dollar fields at the boundary (`fromCents`).
4. **`src/commerce/*`**: `catalog.ts` is deleted. Its product data and the in-memory query (`runCatalogQuery`,
   `matchesQuery`, `searchCatalog`) leave web-kit, and its helpers move to the data-free `src/commerce/product.ts`;
   `catalog-query.ts` keeps only the URL state. The seed and the parity fixture come from the published 0.1.0 (B2), so
   0.2.0 keeps no product data. `taxonomy.ts` keeps its data and adds `departmentOfCategoryPath` and
   `leafCategories`; `cart.ts` becomes shape-only parsing plus stock messages; `orders.ts` gets the order number as
   `Order.id`, `OrderItem.id`, `cancelled` and the admin transition labels, and loses `SEED_ORDERS` and the cookie
   code; `returns.ts` is new (reason slugs and labels, status labels, refund methods, transition labels);
   `wishlist.ts` is deleted; `format.ts` gains `fromCents` and `toCents`.
5. **Checkout id** (`src/commerce/checkout.ts`): `CheckoutState.checkoutId`. `parseCheckout` keeps a valid UUID and
   drops anything else, and `firstIncompleteStep` treats a checkout without one as payment-incomplete.
6. **Stores** (`src/server/*`): `cart.ts` uses the API with a session and the guest cookie without one (priced by
   `POST /api/orders/cart/price`), and a cart write never touches the cookie when `getSession()` throws
   `AuthUnavailableError`; `orders.ts` and `wishlist.ts` call the API only; `returns.ts` and `addresses.ts` are new;
   `checkout.ts` passes `checkoutId` through; `shell.ts` returns `commerceUnavailable`.
7. **Proxy merge** (`src/proxy.ts`), as integration.md's algorithm: `createZoneProxy` becomes async. After the health,
   owner and protected-path checks, a request with a session cookie and a non-empty `cart` cookie triggers
   `POST ${ORDER_INTERNAL_URL}/api/orders/cart/merge` with the shape-checked lines, the forwarded `Cookie` and
   `X-Forwarded-For`, `Origin: PUBLIC_URL` and a 2 s timeout. On 2xx the request goes on without `cart` in its `Cookie`
   header and the response deletes `cart`; on 401, 404, 5xx or a timeout the cookie stays. A junk `cart` cookie is
   deleted without a call. The proxy builds the call from `request.headers` (no `next/headers` there).
8. **UI** (`src/ui/*`): `active-department.tsx` (the PDP's client context) feeds `department-nav-link.tsx`; the shell,
   header and tab bar hide counts when commerce is unavailable; `order-card.tsx`, `order-details.tsx` and
   `order-summary.tsx` handle `cancelled`, item ids and stock messages; `submit-button.tsx` gets a `disabled` prop.
9. **Docs**: the web-kit README and `.env.example` (both URLs). In nextshop-infra, on the same branch name, the
   contract updates integration.md lists: [contracts.md](../contracts.md) §4 (`api/*`, the new `commerce/*` and
   `server/*` lists, the proxy merge) and §5 (`checkoutId`, the guest-only `cart`, the retired
   `wishlist` and `orders` cookies), §3 if B1b hasn't merged yet, and [screens.md](../screens.md)'s "Not in the design"
   table.

### Tests and acceptance

| Test | Must show |
|---|---|
| `test/api-client.test.ts` (new, fetch stubbed) | `catalogFetch` sends none of `Cookie`, `X-Forwarded-For`, `Origin` and `X-Request-Id`, and passes `next: { revalidate: 30 }` without tags; `serviceFetch` forwards `Cookie`, `X-Forwarded-For` and `X-Request-Id`, sets `Origin` and `cache: "no-store"`; in production an unset URL throws without calling fetch, and outside production localhost applies; 4xx gives `ServiceError` with the code; 5xx, a timeout, a network error and a schema failure give `ServiceUnavailableError` |
| `test/proxy.test.ts` | The existing cases still pass, plus integration.md's merge cases: no session or no cart, no call; 2xx, the forwarded `cookie` lacks `cart=` and keeps every other pair, and the response deletes `cart` with `Path=/` and `Max-Age=0`; 401, 404, 500 and a rejected fetch, the request passes and the cookie stays; a junk cart cookie is deleted without a call; no merge for another zone's path, the health path or a 307; `Origin` and `X-Forwarded-For` sent, 2 s timeout |
| `test/server-stores.test.ts` | Cart reads and writes use the API with a session and the cookie without one; `AuthUnavailableError` never writes the cookie; the wishlist makes no call signed out; `getShellData` sets `commerceUnavailable` on an outage and treats 401 as a guest |
| `test/cart.test.ts` | Shape-only `parseCartLines`; the stock message and the blocked flag for each availability |
| `test/checkout.test.ts` (renamed from `checkout-wishlist.test.ts`) | `parseCheckout` keeps a valid `checkoutId` and drops others; `firstIncompleteStep` without a `checkoutId` returns `/checkout/payment`; the address max lengths |
| `test/orders.test.ts`, `test/returns.test.ts` (new) | `statusLabel` for all four visible statuses, including "Cancelled 12 Oct"; `normaliseOrderNumber`; the order schema refuses `pending` and `failed`; reason slugs and labels, status labels, `isReturnReason` and `isRefundMethod` |
| `test/catalog-query.test.ts`, `test/api-catalog.test.ts` (new), `test/product.test.ts` (renamed from `catalog.test.ts`) | URL parsing unchanged, with the `runCatalogQuery` cases dropped; `catalogQueryParams` sends cents, the joined `path` and repeated `type`, and drops out-of-range values; `shortName`, `discountPercent` and `productTaxonomy` with hand-made products |
| `test/live-api.test.ts` (live API check, new) | Skipped unless `WEB_KIT_LIVE_API=1`. With merged B2 and B3 running (`npm run dev`), it signs in through `POST $AUTH_INTERNAL_URL/api/auth/sign-in/email` as `E2E_CUSTOMER_EMAIL` and `E2E_ADMIN_EMAIL` (with their passwords and `Origin: PUBLIC_URL`), creates demo orders, and calls every read function in `src/api/catalog.ts` and `src/api/orders.ts`, plus guest pricing and one cart write and merge. Every response passes its zod schema |

B4 is accepted when every row passes and:

- `npm run lint`, `typecheck`, `test` and `build` pass with `-w packages/web-kit`, and the pull request's CI is green.
- `WEB_KIT_LIVE_API=1 npm run test -w packages/web-kit -- test/live-api.test.ts` passes against merged B2 and B3.
- The zone deploys were off before the merge: deployment.md's step 0 printed `DEPLOY_ENABLED  false` for all four
  zones.
- 0.2.0 is published, and each zone's `feat/b5-zones` branch pins it, with its lockfile, while every zone's `main`
  still pins 0.1.0.
- The nextshop-infra pull request with the contract and screens updates is merged.

### PR and release

1. The account owner runs deployment.md's step 0 (zone deploys off), with `--only` from B1b.
2. A teammate merges `feat/b4-web-kit` in web-kit and in nextshop-infra.
3. With B2 and B3 merged and `npm run dev` up, run the live API check.
4. Release 0.2.0 as the README's [Releasing a kit](README.md#releasing-a-kit) says.
5. With every zone on `feat/b5-zones`, run `node scripts/bump-kit.mjs web-kit 0.2.0` and `npm install`, then commit
   each zone's `package.json` and `package-lock.json` on that branch, never on `main`.
6. If B5 or B6 later finds a contract mismatch, fix web-kit and release 0.2.1 the same way, then bump the zone
   branches again.

**Done when** every acceptance item holds.

## B5: zones

**Goal.** All four zones run on web-kit 0.2.0 and the services, with the new account and admin screens. The pull
requests are green and wait, as drafts, for the cut-over window.

| Repos | Owner | Starts when | Gate | Estimate |
|---|---|---|---|---|
| `zones/storefront`, `zones/checkout`, `zones/account`, `zones/admin` | Frontend (the catalog developer can take admin's product and stock screens) | B4 under way | Four draft PRs, web-kit 0.2.0 pinned, CI green; merged only in the cut-over window | 14 d: storefront 3, checkout 3.5, account 3, admin 4.5 |

Read first: integration.md's Checkout, Account, Storefront, Admin and "Environment and contracts" sections, and its
coverage table. Deleting `commerce/catalog.ts` makes every zone import of `products`, `deals`, `getProduct`,
`productsUnder` or `departmentOfPath` fail to compile; that list, plus the coverage table, is the to-do list.

### Tasks

**All four zones**

1. On `feat/b5-zones`, build against the local web-kit (linked while its version is 0.1.0). After the release, take
   the bump-kit commit described in B4.
2. **Env**, as integration.md's zone env table: `CATALOG_INTERNAL_URL` and `ORDER_INTERNAL_URL` in each `lib/env.ts`,
   required in production, with the local defaults `http://localhost:4001` and `http://localhost:4002`. checkout moves
   to the account and admin pattern: in production all four URLs are required, and `defaultedKeys` and its warning in
   `instrumentation.ts` go. Update `.env.example` and the README in each zone.

**storefront**

3. **Home** (`app/(shop)/page.tsx`): "Popular right now" calls `sort=reviews&pageSize=8`; deals and the department
   counts come from the API.
4. **Listings**: `/products`, `/category/[...slug]` and `/search` call the products API (web-kit turns dollar `min`
   and `max` into cents), fill in zero type counts from the taxonomy, and take the rails from `GET /departments` and
   the search rail from `GET /search/refine`, keeping the no-results fallback (`components/catalog/*`).
5. **PDP** (`app/(shop)/products/[productId]/page.tsx`): an archived product shows "No longer available" and can't be
   bought; a draft or unknown id gets the not-found page. The page fills the active-department context, and the
   wishlist state shows only when signed in.
6. **`lib/actions.ts`**: `addToCart` calls the cart API when signed in and writes the cookie for a guest, mapping
   `line_max_qty` and `cart_full` to the existing messages; `toggleWishlist` requires sign-in and maps
   `wishlist_full`; `trackOrder` calls `POST /api/orders/track`, maps 404 to "missing" and 429 `rate_limited` to
   integration.md's message.

**checkout**

7. **`/cart`** (`app/cart/page.tsx`): the stock messages on each line ("Only N left", "Out of stock", "No longer
   available") and, while `canCheckout` is false, integration.md's notice above the Checkout button. The button stays
   a link; the review page disables "Place order".
8. **`lib/actions.ts`**:
   - `updateCartLine` sets the quantity through the API (0 removes) or, for a guest, in the cookie;
   - `saveForLater` requires sign-in and writes the wishlist before removing the cart line;
   - `saveShipping` is unchanged;
   - `savePayment` sets `checkoutId = crypto.randomUUID()` when the cookie has none and keeps it afterwards;
   - `placeOrder` posts `{address, payment, expectedTotalCents}` with `Idempotency-Key: <checkoutId>`. Success (201 or
     200) clears the checkout cookie and redirects to `/order/<orderNumber>`. 409 `out_of_stock`, 409 `unavailable`,
     409 `price_changed`, and 503 or a timeout redirect to `?error=stock`, `?error=unavailable`, `?error=price` and
     `?error=busy`. `?error=too-large` goes.
9. **`/checkout/review`**: renders the API cart with a hidden `expectedTotalCents`, disables "Place order" when
   `canCheckout` is false, shows one message per error, and shows delivery as placement plus 5 days.
10. **`/checkout/shipping`**: pre-fills from the checkout cookie, else the default address, else the most recent one
    (`GET /addresses`), instead of `getOrdersFor`.
11. **`/order/[orderId]`**: `GET /api/orders/:orderNumber`; a 404 gets the not-found page.

**account**

12. **Overview** (`app/account/page.tsx`): the orders tile uses the list's `total`; the wishlist and "Eligible to
    return" tiles use the API.
13. **Orders**: `/account/orders` asks for `pageSize=48`. In `/account/orders/[id]`, add `cancelled` to the `reached`
    progress map (a `Record<OrderStatus, number>`, so typecheck fails until it's there) and show no Track or Return
    action for a cancelled order.
14. **Returns**: `/account/returns` lists `GET /returns` with the status labels; `/account/returns/new` lists
    `GET /returns/eligible` with the form value `<orderNumber>:<orderItemId>`; `startReturn` posts
    `{orderNumber, orderItemId, reason, refundMethod}` with the reason slug and maps `already_returned` and
    `not_eligible`. In `lib/account.ts`, `returnValue` and `parseReturnValue` switch to `orderItemId`, the reasons come
    from web-kit, and `shippedAddresses` goes.
15. **Addresses**: `/account/addresses` lists `GET /addresses`, with the new Server Actions `makeAddressDefault`
    (`PATCH /api/orders/addresses/:id`) and `removeAddress` (`DELETE /api/orders/addresses/:id`), which call
    `requireUser()` first. Keep "Add a new one during checkout."
16. **Wishlist and buy again**: `/account/wishlist` and `toggleWishlist` use the API; `buyAgain` sends the order's lines
    to `POST /cart/items` in one call.

**admin**

17. **Overview**: real numbers from `GET /api/catalog/admin/stats` and `GET /api/orders/admin/stats`. Remove
    "Everything here is read-only in Phase 1." and the mock and seed hints.
18. **Products**: `/admin/products` loads `GET /api/catalog/admin/products?pageSize=200` into the existing
    client-filtered table (`lib/products.ts` builds the rows from the API). The new `/admin/products/new` and
    `/admin/products/[id]` pages, with the Server Actions `createProduct`, `updateProduct` and `adjustStock`, edit name,
    brand, the leaf category (a select from web-kit's taxonomy), price, compareAt (above the price, or empty), status
    and colour rows (name and hex). Rating and reviews are read-only, and current stock shows with a +/- adjustment.
19. **Orders**: `/admin/orders` lists `GET /api/orders/admin/orders` (status and `q`) instead of `SEED_ORDERS` and the
    demo notice. The new `/admin/orders/[orderNumber]` page shows the detail and, through `setOrderStatus`, only the
    allowed next transitions; cancel releases stock.
20. **Returns**: the new `/admin/returns` page with `setReturnStatus` (approve, reject, received, refunded), and a
    "Returns" entry in `components/admin-nav.tsx`.
21. Every new admin Server Action calls `requireAdmin()` first.

### Tests and acceptance

| Test | Must show |
|---|---|
| storefront `test/env.test.ts`; checkout, account and admin `lib/env.test.ts` | In production, a missing `CATALOG_INTERNAL_URL` or `ORDER_INTERNAL_URL` fails validation, in checkout as well; outside production the local defaults apply |
| storefront `test/actions.test.ts` (new, web-kit mocked) | `addToCart` uses the cart API when signed in and the cookie when not; `toggleWishlist` sends a guest to `/login?next=/products/<id>`; `trackOrder` maps 404 and 429 |
| checkout `lib/actions.test.ts` (rewritten) | `placeOrder` sends `Idempotency-Key` = `checkoutId` and `expectedTotalCents`, and maps 409 `out_of_stock`, `unavailable` and `price_changed`, and 503 or a timeout, to `?error=stock`, `unavailable`, `price` and `busy`; `savePayment` creates a `checkoutId` once and keeps it; `saveForLater` requires sign-in |
| account `lib/account.test.ts` | Return values are `<orderNumber>:<orderItemId>`, and `parseReturnValue` rejects every other shape |
| account `lib/actions.test.ts` (new) | `startReturn` posts the slug and the item id; `buyAgain` sends one request with every line; `makeAddressDefault` and `removeAddress` call `requireUser()` first |
| admin `lib/products.test.ts`, `lib/actions.test.ts` (new) | Rows build from the API shape; the product form refuses a compareAt at or below the price; every action calls `requireAdmin()` first |

B5 is accepted when every row passes and:

- Each zone passes `npm run lint`, `typecheck`, `test` and `build` with `-w zones/<zone>`, and each draft pull request's
  CI is green with web-kit 0.2.0.
- The B6 suite is green locally with all four zones on `feat/b5-zones`, and in one `e2e.yml` run with
  `branch=feat/b5-zones`.
- Every row of integration.md's coverage table maps to a change in one of the four pull requests.

### PR and release

One draft pull request per zone (`gh pr create --draft`), all on `feat/b5-zones`, linked to each other. Keep them
rebased on `main` and green. They merge only in B7 step 5.

**Done when** every acceptance item holds and the four drafts are green.

## B6: end-to-end tests

**Goal.** Playwright coverage for the new journeys, a CI workflow that runs the full suite against the whole stack, and
the `@prod` subset deployment.md's production e2e policy describes.

| Repos | Owner | Starts when | Gate | Estimate |
|---|---|---|---|---|
| nextshop-infra: `e2e/`, `.github/workflows/e2e.yml`, `e2e/README.md`, `docs/env-matrix.md` | Frontend (catalog writes the stock, taxonomy and services specs; platform writes `e2e.yml`) | B2 to B5 run locally | Full suite green locally; one green `e2e.yml` run before the cut-over | 6 d |

Read first: integration.md's coverage table and "e2e helper", and deployment.md's "Production e2e policy".

### Tasks

1. **Helpers** (`e2e/tests/helpers.ts`):
   - `seedCheckoutCookies` adds `checkoutId: randomUUID()` (from `node:crypto`) to the `checkout` cookie.
   - New: `signIn(page, account)`; `createDemoOrders(page)`, which posts to `/api/orders/demo-orders` with
     `Origin: BASE_URL` and returns the order numbers (`requireSameOrigin` refuses a write that carries a cookie but no
     `Origin`); and admin request helpers for stock deltas and status changes, sending the same `Origin`.
   - Accounts come from `E2E_CUSTOMER_*`, the new `E2E_CUSTOMER2_*` and `E2E_ADMIN_*`.
2. **Global setup** (`e2e/global-setup.ts`, wired in `playwright.config.ts`): only when `isLocalRun()` is true, it signs
   up `E2E_CUSTOMER_EMAIL` and `E2E_CUSTOMER2_EMAIL` through `POST /api/auth/sign-up/email` when signing in fails. It
   never runs against a remote base URL.
3. **`e2e/tests/contract.ts`**: the `checkout` cookie shape gains `checkoutId`.
4. **New specs**, listed below. Specs that change stock or statuses run in the desktop project only, in serial mode
   (`test.describe.configure({ mode: "serial" })`), and each owns distinct product ids, away from the seeded low-stock
   items and the golden path's product 1, so parallel workers never collide.
5. **`screenshots.spec.ts`**: the order confirmation and order detail shots use numbers from `createDemoOrders`
   instead of 1001.
6. **The `@prod` subset**, as deployment.md's policy lists: tag the routing contract tests in `routing.spec.ts`, the
   read-only specs below, and the golden path. The golden path runs on a non-local run only when `E2E_PROD_ORDER=1`.
   Specs that need demo orders or change stock skip when `isLocalRun()` is false.
7. **`.github/workflows/e2e.yml`**, on `workflow_dispatch` only, with a `branch` input (default `main`) and a 45-minute
   timeout:
   1. Check out nextshop-infra at the dispatched ref, then run `actions/setup-node` with node 24 and
      `package-manager-cache: false` (there's no root lockfile, as in `ci.yml`).
   2. Run `npm run clone` with `GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}`: the nested repos are public, so the workflow's
      own token can clone them. Then switch each nested repo to the `branch` input when
      `git ls-remote --exit-code --heads origin "$BRANCH"` finds it; the others stay on `main`. Pass the input through
      `env`, not straight into the script.
   3. Run `npm install` with `NODE_AUTH_TOKEN: ${{ secrets.GITHUB_TOKEN }}`.
   4. Generate `BETTER_AUTH_SECRET` and the e2e passwords with `openssl rand`, mask them (`::add-mask::`), and export
      them to `$GITHUB_ENV` along with `MAIL_OUTBOX_FILE=.mail/outbox.jsonl` and `DEMO_ORDERS_ENABLED=true`.
   5. Start `npm run dev` in the background, logging to a file. It builds the kits, brings up Postgres and Caddy from
      `dev/compose.yml` and runs the seven apps. Poll the health paths through http://localhost:3000 for up to 180 s.
   6. Create the admin: `printf '%s\n' "$E2E_ADMIN_PASSWORD" | npm run admin:create -- --email "$E2E_ADMIN_EMAIL"
      --name "E2E Admin" --password-stdin`.
   7. Run `npx playwright install --with-deps chromium`, then `npm run e2e`.
   8. On failure, upload `e2e/test-results/` and the dev log as artifacts.
8. **One-time setup for `e2e.yml`** (account owner):
   - nextshop-infra added with Read access under service-kit's **Manage Actions access**, as it already is for web-kit.
     auth-service still pins service-kit 0.1.0, which the workspace install then fetches from GitHub Packages.
   - no token for the nested repos while they're public. If one goes private again, add the repository secret
     `WORKSPACE_READ_TOKEN`, a fine-grained token with read-only Contents access to the ten nested repos, and use it as
     `GH_TOKEN` in step 2.
9. **Docs**: `e2e/README.md` (the new specs, variables, workflow and the production command) and the tooling rows in
   [env-matrix.md](../env-matrix.md): `E2E_CUSTOMER2_EMAIL`, `E2E_CUSTOMER2_PASSWORD`, `E2E_PROD_ORDER`,
   `TEST_DATABASE_ADMIN_URL` and `WEB_KIT_LIVE_API`.

A run of `e2e.yml` takes roughly 20–30 minutes, so dispatch it for the B5 set before the cut-over and after big
changes, not on every pull request.

### Specs and acceptance

| Spec | Must show | Projects |
|---|---|---|
| `cart-merge.spec.ts` | Lines a guest put in the cookie appear in the account cart on the first signed-in request, at `min(10, max(account, guest))`, with the account lines' order kept; the `cart` cookie is gone afterwards; a reload doesn't double anything | both |
| `cart-sessions.spec.ts` | A line added in one browser context shows in a second context signed in as the same customer, and not for a guest | both |
| `checkout.spec.ts` | The golden path, tagged `@prod`, follows deployment.md's five steps: empty the shopper's account cart, add product 1 as a guest, sign in (the proxy merges), check out with card 4242, then the admin cancels at `/admin/orders/<n>` and the shopper's `/account/orders` shows it cancelled with the stock restored. Locally it also checks that the cart is empty after placing, that `/account/addresses` shows the address as the default, and that replaying `POST /api/orders` with the same `Idempotency-Key` returns the same `orderNumber` | desktop |
| `stock.spec.ts` | Stock 3 shows "Only 3 left" on `/cart` and the review page; stock 0 shows "Out of stock" with "Place order" disabled; two customers racing for the last unit give one order and one `?error=stock`; an archived product shows "No longer available" on the PDP and in the cart | desktop, serial |
| `admin-orders.spec.ts` | `processing → in-transit → delivered`, with only the allowed transitions offered at each step; cancelling restores the product's stock on its admin page | desktop, serial |
| `returns.spec.ts` | On a demo delivered order, a started return shows as Requested on `/account/returns`, then moves through approved, received and refunded as the admin acts; a second return for the same item is refused | desktop, serial |
| `ownership.spec.ts` | Customer B gets the not-found page for A's `/account/orders/<n>` and `/order/<n>`, and A's address isn't on B's `/account/addresses` | desktop |
| `wishlist.spec.ts` | Signed out, the PDP's wishlist toggle and the cart's "Save for later" lead to `/login?next=…`; signed in, a saved product shows on `/account/wishlist` | both |
| `track.spec.ts` | Order number plus email shows the status; a wrong email shows the same "not found" as a wrong number | both |
| `browse.spec.ts` (`@prod`) | The home page's popular products, a department listing with filters, search, product 1's page, and a guest cart priced on `/cart` | both |
| `pages.spec.ts` (`@prod`) | The e2e shopper's account overview, orders, returns, addresses and wishlist render, and so do the admin's overview, products, orders and returns | desktop |
| `taxonomy.spec.ts` (`@http`, `@prod`) | `GET /api/catalog/departments` has the same slugs, names and order at all three levels as web-kit's `commerce/taxonomy.ts` | desktop |
| `services.spec.ts` (`@http`, `@prod`) | `GET /api/catalog/products/1` answers 200 with `Cache-Control: public, max-age=30, stale-while-revalidate=60`; `GET /api/catalog/admin/products` and `GET /api/orders/admin/orders` answer 401; `POST /api/catalog/internal/stock/reservations/<uuid>/release` with no body answers 404 | desktop |

B6 is accepted when:

- `npm run e2e` is green locally, in both projects, against `npm run dev` with merged B2 and B3, the four zones on
  `feat/b5-zones` and `DEMO_ORDERS_ENABLED=true`. The existing `routing`, `guards` and `sessions` specs still pass.
- `e2e.yml`, dispatched with `branch=feat/b5-zones`, is green.
- `npm run e2e -- --project=desktop --grep @prod --list` lists only read-only checks and the golden path.

### PR and release

One pull request, `feat/b6-e2e`, merged by a teammate once the suite is green locally. It changes nothing in
production. The services' health tests in `routing.spec.ts` keep their non-local skip until B7 step 6.

**Done when** every acceptance item holds and the pull request is merged.

## B7: AWS rollout

**Goal.** catalog-service and order-service live in production, then the four zones switched over together in one
window, with smoke, the production e2e subset, a memory check and the docs to prove it.

| Repos | Owner | Starts when | Gate | Estimate |
|---|---|---|---|---|
| nextshop-infra (`smoke.yml`, `e2e/`, `deploy/`, docs), GitHub repo variables, the AWS account | Platform with the account owner | Base AWS deploy done ([deploy.md](../deploy.md) steps 1–11). Steps 1–4 need B1b ready and B2, B3 merged; step 5 needs the B5 drafts green and B6 accepted | Smoke and the production e2e subset green after the cut-over; memory acceptance passed; docs updated | 2 d, including a window of about an hour |

Every step is run by the account owner, or approved by them one step at a time, as the README's
[deploy rules](README.md#deploys-and-aws) say. [deployment.md's rollout runbook](deployment.md) has the commands for
each step; this table is the order and the proof each step needs before the next one starts.

```mermaid
flowchart TD
  s0["0. Zone deploys off (before the B4 merge)"] --> s1["1. internal-api-token in SSM"]
  s1 --> s2["2. Merge B1b; sync-host; check render-env; stack-deploy"]
  s2 --> s3["3. catalog-service: enable, deploy, verify"]
  s3 --> s4["4. order-service: enable, deploy, verify"]
  s4 --> g["5.1 Go or no-go"]
  g --> rec["5.2 Record the four zone tags"]
  rec --> merge["5.3 Merge the four zone PRs"]
  merge --> dep["5.4 Zone deploys on; dispatch all four"]
  dep --> ok{"5.5 smoke and 5.6 @prod e2e green?"}
  ok -->|yes| s6["6. Post-cut-over infra PR; memory acceptance"]
  ok -->|no| rb["5.7 Grouped rollback to the recorded tags;<br/>zone deploys off; fix forward"]
```

| Step | Action | Proof |
|---|---|---|
| 0 | Before the B4 merge: `node scripts/set-repo-vars.mjs --only storefront,checkout,account,admin --disable` | `gh variable list` shows `DEPLOY_ENABLED  false` in all four zone repos |
| 1 | In CloudShell, upload `aws/cloudshell-secrets.sh` from `feat/b1b-infra` and run it | It prints `wrote   /nextshop/prod/internal-api-token` and keeps every existing value |
| 2 | Merge the B1b pull request (sync-host starts by itself); run stack-deploy for `InstanceType` | render-env's lines match [B1b's last row](#b1b-infrastructure), with no token warning; stack-deploy reports no resource change |
| 3 | `node scripts/set-repo-vars.mjs --only catalog-service --phase2`, dispatch `deploy.yml` in nextshop-catalog-service, watch it | The run is green; `/api/catalog/healthz` reports the commit; `GET /api/catalog/products` reports `"total":72`; `/api/catalog/products/1` answers 200, `/api/catalog/admin/products` 401, the internal `POST …/release` 404; the container log shows the migrations, seed included |
| 4 | `node scripts/set-repo-vars.mjs --only order-service --phase2`, dispatch, watch | `/api/orders/healthz` reports the commit; `GET /api/orders/cart` answers 401; `POST /api/orders/cart/price` for product 1 returns a `subtotalCents`; `printenv INTERNAL_API_TOKEN \| sha256sum` is identical in both containers |
| 5.1 | Go or no-go, the day before | Every item on deployment.md's checklist holds: zone PRs green on 0.2.0, B6 green locally and in `e2e.yml`, both services healthy, the new URLs in all four zone env files, the e2e shopper ready, testers told |
| 5.2 | In a host shell, record `STOREFRONT_TAG`, `CHECKOUT_TAG`, `ACCOUNT_TAG` and `ADMIN_TAG` from `/srv/nextshop/images.env` into `/root/cutover-tags.txt` | Each zone's health `sha` equals its recorded tag without `sha-` |
| 5.3 | Mark the four B5 drafts ready and merge them; deploys are off, so each Deploy run skips its job | Four squash merges, and four skipped Deploy runs |
| 5.4 | `node scripts/set-repo-vars.mjs --only storefront,checkout,account,admin`, then dispatch `deploy.yml` in all four zone repos at once and watch them | Four green runs, each health path reporting its new commit |
| 5.5 | Dispatch `smoke.yml`; then a private-window check of the home page, a product page and a guest `/cart` | Smoke green |
| 5.6 | `E2E_BASE_URL=https://dXXXX.cloudfront.net E2E_PROD_ORDER=1 npm run e2e -- --project=desktop --grep @prod`, with the e2e shopper's and the admin's credentials in the `E2E_*` variables | All green; the golden-path order cancelled, and its stock back |
| 5.7 | Any red that isn't an obvious flake, decided within 30 minutes: zone deploys off, `deploy.sh <zone> <recorded tag>` for all four, smoke again, then fix forward on the zones' `main` and repeat from 5.1. Never one zone alone; the services stay | The four zones on their recorded tags, and smoke green |
| 6 | `feat/b7-post-cutover`, deployment.md's step 6 changes: the backend checks in `smoke.yml` (an optional method argument; the health paths, `/api/catalog/products/1` 200, `/api/catalog/admin/products` and `/api/orders/admin/orders` 401, the internal `POST …/release` 404); the non-local skip removed from the services' health tests in `e2e/tests/routing.spec.ts`; the `phase2` compose profile retired (`deploy/compose.yml`, `deploy/bin/lib.sh`, `deploy.sh`, `restore.sh`, infra `ci.yml`); and the [B7 docs](#docs) | After the merge: a dispatched smoke run green with the new `ok /api/...` lines, and the read-only `@prod` subset (without `E2E_PROD_ORDER`) green |
| Memory | Right after the step 5.6 run and again about 24 hours later, deployment.md's commands in a host shell (`docker stats --no-stream`, `docker inspect … OOMKilled … RestartCount`, `free -m`) | Every container `oom=false`, `restarts=0` and below 90% of its cap; the numbers recorded in the step 6 pull request. Otherwise apply deployment.md's "When the numbers say otherwise" table |

### Docs

The step 6 pull request finishes the docs earlier phases didn't already change (contracts.md §3 came with B1b, §4 and
§5 with B4; env-matrix.md with B1b and B6; the services' READMEs with B2 and B3):

- [deploy.md](../deploy.md) §11: the production Playwright command gets `--grep @prod`.
- [runbooks.md](../runbooks.md): the new "Rotate the internal API token" section, from deployment.md's Operations.
- `deploy/README.md`: the services' readiness healthcheck, and no `phase2` profile.
- [architecture.md](../architecture.md#phase-2): the memory paragraph, the Phase 2 section and "Data in Phase 1: demo
  cookies" describe what's live.
- The root `README.md`: catalog-service and order-service are no longer skeletons.
- Anything that turned out differently from docs/backend gets fixed in the doc it belongs to.

### Follow-ups

Not on the critical path, and not part of B7's gate:

- **auth-service on service-kit 0.2.0.** A deliberate pull request of its own: bump the pin, run auth-service's
  tests, and optionally replace its `maskEmail` with service-kit's. It keeps its Better Auth migrate. Merging it deploys
  auth-service, so the account owner picks the time.
- **Admin session refresh.** The known Phase 1 limitation in architecture.md (admin pages calling `list-users`) is
  unchanged by this work.

**Done when** every step has its proof and the README's [definition of done](README.md#definition-of-done) holds.

## Risk register

| # | Risk | Impact | Mitigation in this plan | Caught by |
|---|---|---|---|---|
| 1 | Stock oversold or lost when place-order times out, is retried, double-submitted or cut off by a deploy | Wrong stock; orders that can't be fulfilled | The order row is the source of truth; reserve and release are idempotent, with a tombstone; no transaction stays open across the network call; the reconciler; admin cancel's retry flag | `test/saga-failures.test.ts`, `test/reconciler.test.ts`, `test/reservations.test.ts`, `stock.spec.ts` |
| 2 | One shopper sees another's order or address (order numbers are sequential) | Privacy breach | The ownership rule, with the owner predicate in the same statement; 404, never 403; `requireAdmin` once per admin router | `test/ownership.test.ts`, `ownership.spec.ts` |
| 3 | A zone merge auto-deploys API-backed code before the services exist, or zones go live one at a time | Broken checkout; carts split between cookies and `order_db` | Zone deploys off before the B4 merge; draft B5 pull requests; one cut-over window; grouped rollback to recorded tags | B7 steps 0 and 5 |
| 4 | Drizzle silently skips a migration merged out of order, or an enum change fails inside a batch | Schema drift; failed deploys | `migrate()`'s out-of-order guard; `drizzle-kit check` and the generate check in CI; text plus CHECK instead of pgEnum; expand/contract; a manual `backup.sh` before destructive migrations | `test/migrate.test.ts`, service CI |
| 5 | Memory on the 2 GiB host (1,920 MiB of caps) | OOM kills, swapping, a slow site | Heap 80 at 128m; the Docker smoke under `--memory=128m`; B7's memory acceptance; deployment.md's fallbacks (services at 160m, zones at 224m with heap 140, t4g.medium) | B2 and B3 Docker smoke, B7 memory row |
| 6 | Personal data in logs: query params in `DrizzleQueryError`, emails on `/track` | Data exposure | `toAppError` and the `err` serializer; `maskEmail`; track never logs the submitted email; `x-internal-token` redacted | `test/logger.test.ts`, `test/track.test.ts` |
| 7 | The internal API reachable from outside, or a weak token | Anyone could reserve or release stock | Mounted at the root, never under `/api/catalog`; a 32+ character token compared by SHA-256 digest with `timingSafeEqual`; fails closed | `test/internal-routes.test.ts`, `services.spec.ts`, the smoke 404 check |
| 8 | Listings and search behave differently from Phase 1 | Wrong results and counts | Parity tests against web-kit 0.1.0's own output; the taxonomy check | `test/parity.test.ts`, `taxonomy.spec.ts` |
| 9 | A guest cart lost or doubled at sign-in | Lost sales | An idempotent max-rule merge in the proxy; the cookie kept and retried on any failure | `test/cart-merge.test.ts`, `test/proxy.test.ts`, `cart-merge.spec.ts` |
| 10 | The services and web-kit (or order-service's catalog stub) drift apart | Runtime errors after the cut-over | The api.md freeze; `openapi.json` checks; zod on every web-kit response; the live API check before the release; e2e against the real pair; a 0.2.1 patch path | `test/openapi.test.ts`, `test/live-api.test.ts`, B6 |
| 11 | A missing secret stops every host sync, or a misconfigured zone passes its health check on a localhost fallback | Outage, or silent misrouting | render-env writes the token with `param` and a warning, never `require`; the services' zod requires it in production; web-kit and the zones' env schemas refuse to run without the URLs in production | Service and zone env tests, render-env's log |
| 12 | Next's fetch cache grows per session or serves admin data from cache | Memory pressure, stale or leaked data | `catalogFetch` sends no request headers and no tags; personal and admin calls use `no-store`; place-order is authoritative on stock | `test/api-client.test.ts` |
| 13 | A kit release goes wrong: auth-service bumped by accident, or consumer CI red before the publish | An unplanned auth-service deploy; blocked pull requests | One release owner; auth-service's bump discarded after bump-kit; kit first, consumers after; pins only on phase branches | B1 and B4 acceptance |
| 14 | A repo goes private again and uses up GitHub Free's included Actions usage ($12 a month; public repos have no quota) | CI and deploys stop in the private repos until the next billing cycle | Keep the repos public; `e2e.yml` on demand only; `paths-ignore` and cancel-in-progress kept | The billing page ([runbooks.md](../runbooks.md#github-actions-minutes)) |

## Definition of done

**Per phase**: the "Done when" line at the end of each phase section, which always includes every acceptance item.

**Overall**: the README's [definition of done](README.md#definition-of-done) is the checklist. This table says which
evidence ticks each item:

| README item | Evidence |
|---|---|
| Every box ticked, every pull request merged | The README checklist; `npm run status` shows no unpushed work in the eleven repos |
| Kits 0.2.0 published and pinned; auth-service unchanged or bumped on its own | B1 and B4 acceptance; auth-service's `package.json` still pins 0.1.0, or its deliberate pull request |
| Services live, health reports the SHA, healthchecks pass on `/readyz` | B7 steps 3 and 4; `dc ps` shows both services healthy |
| Endpoints behave as api.md says; `openapi.json` current | The B2 and B3 test tables; `test/openapi.test.ts` in both CIs |
| Migrations and the seed committed; `drizzle-kit check` passes; migrate at startup under the lock | `test/migrations.test.ts`, the CI migration step, `test/migrate.test.ts` |
| The zones run on the APIs; the `wishlist` and `orders` cookies are unread; `cart` is guest-only and merges | B4's `test/server-stores.test.ts` and `test/proxy.test.ts`; `cart-merge.spec.ts` |
| integration.md's coverage table fully implemented | B5 acceptance |
| Ownership tests, internal 404, no params in logs | `test/ownership.test.ts`, `test/internal-routes.test.ts`, `services.spec.ts`, `test/logger.test.ts` |
| e2e green locally and in CI; smoke and the production subset after the cut-over; golden-path order cancelled | B6 acceptance; B7 steps 5.5 and 5.6 |
| Smoke has the new checks | B7 step 6 |
| `docker stats` under the caps, `OOMKilled=false` | B7's memory row |
| The docs match the code | The doc changes in B1b, B4 and B6; B7's [Docs](#docs) |
