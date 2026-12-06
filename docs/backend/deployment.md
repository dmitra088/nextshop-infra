# Backend deployment

How catalog-service and order-service go live on the production host, and how the four zones switch from mock data
and cookies to them in one cut-over window. This sits on top of the Phase 3 base deploy in [../deploy.md](../deploy.md)
(auth-service and the four zones on mock data). That deploy can happen first and on its own; the backend is an
additive release on top of it. What the services and zones do is in [api.md](api.md), [database.md](database.md) and
[integration.md](integration.md); phases, owners and acceptance criteria are in [execution-plan.md](execution-plan.md).

| Who | When | What |
|---|---|---|
| Platform | Before the first B4 or B5 commit lands on a zone's `main` | Runbook step 0: pause the zones' deploys |
| Platform (B1b) | Right after service-kit 0.2.0 is released (B1), alongside B2 and B3 | The [infra changes](#infra-changes), as one pull request that is ready early |
| Platform with the account owner (B7) | Steps 1 and 2 once the base deploy is live and the B1b pull request is green, so each service can deploy as soon as its phase passes; steps 3 and 4 as soon as B2 and B3 are merged; steps 5 and 6 last | The rollout, the [memory check](#memory-budget) and the doc updates |

Before you start:

- [../deploy.md](../deploy.md) is done end to end: the stack, the secrets, sync-host, the five apps deployed, the admin
  seeded, smoke green.
- You can open a host shell ([../runbooks.md](../runbooks.md#open-a-shell-on-the-host)), and `gh` is logged in as
  `dmitra088`.
- Commands for your PC are Git Bash, run from the workspace root. `dXXXX.cloudfront.net` stands for the distribution's
  domain.

## At a glance

| Step | What | Gate | Where | Takes |
|---|---|---|---|---|
| 0 | Pause the four zones' deploys | Before the first B4/B5 commit on a zone's `main` | your PC | 2 min |
| 1 | Create the `internal-api-token` SecureString | B1b PR ready | CloudShell | 5 min |
| 2 | Merge the B1b PR, sync the host, check the rendered env keys | Step 1 done | GitHub | 10 min |
| 3 | Turn on and deploy catalog-service; the seed runs as a migration | B2 merged, step 2 done | your PC, GitHub | 15 min |
| 4 | Turn on and deploy order-service | B3 merged, step 3 verified | your PC, GitHub, host | 15 min |
| 5 | Zone cut-over window: the four zones together, smoke, production e2e; on failure a grouped rollback | B4 released, B5 PRs green, B6 accepted (green locally and in one `e2e.yml` run), step 4 verified | your PC, host | 45–60 min |
| 6 | Post-cut-over infra PR: backend smoke checks, e2e, retire the `phase2` profile | Step 5 passed | GitHub | 15 min |

Until step 5 nothing calls the services except the checks in this runbook, so steps 3 and 4 can't affect shoppers.

## What already exists

Phase 1 staged most of the backend's deploy path. Each row was checked against the code:

| Piece | Where | State |
|---|---|---|
| ECR repositories `nextshop/catalog-service` and `nextshop/order-service` (scan on push, keep the last 5 images) | `aws/stack.yaml`: `CatalogServiceRepository`, `OrderServiceRepository` | Ready |
| The Run Command document `nextshop-deploy` accepts `catalog-service` and `order-service` as `app` | `aws/stack.yaml`: `DeployDocument` | Ready |
| The `nextshop-deploy` role trusts `repo:dmitra088@44958223/nextshop-*:ref:refs/heads/main` running `deploy-app.yml@refs/heads/main`, which covers both service repos | `aws/stack.yaml`: `DeployRole` | Ready |
| `deploy-app.yml` accepts both apps. Each service repo's `deploy.yml` calls it with `/api/catalog/healthz` or `/api/orders/healthz` and runs only when `DEPLOY_ENABLED == 'true'`, which is unset today | `.github/workflows/deploy-app.yml`, `services/*/.github/workflows/deploy.yml` | Ready |
| The instance role reads every `/nextshop/prod/*` parameter and decrypts through SSM, so a new SecureString needs no IAM change | `aws/stack.yaml`: `InstanceRole` (`ReadConfig`, `DecryptConfigViaSsm`) | Ready |
| Only auth-service can use the instance role from a container: it has the fixed address `172.30.0.10`, and `bin/imds-guard.sh` drops every other container's traffic to the instance metadata service. catalog-service and order-service get automatic addresses (from `172.30.0.128/25`), so they're blocked, and they need no AWS credentials. If one ever does, it needs a fixed `ipv4_address` in the low half of the subnet (`172.30.0.2` to `.127`) and its own `RETURN` rule in `bin/imds-guard.sh` | `deploy/compose.yml` (`networks`, auth-service's `ipv4_address`), `deploy/bin/imds-guard.sh` | Ready, unchanged |
| Compose services `catalog-service` and `order-service` behind the `phase2` profile: `mem_limit: 128m`, `--max-old-space-size=96`, healthcheck on `/healthz`, env from `/srv/nextshop/env/<app>.env` | `deploy/compose.yml`: `x-phase2-service` | Heap and healthcheck change |
| `deploy.sh` adds `--profile phase2` for both (`PHASE2_APPS`). Their tags live in `/srv/nextshop/images.env` as `CATALOG_SERVICE_TAG` and `ORDER_SERVICE_TAG`, absent until the first deploy | `deploy/bin/deploy.sh`, `deploy/bin/lib.sh` | Ready |
| Caddy sends `/api/catalog`, `/api/catalog/*` to `catalog-service:4000` and `/api/orders`, `/api/orders/*` to `order-service:4000`. Every other path, including `/internal/*` and `/readyz`, goes to the storefront | `deploy/Caddyfile` | Ready, unchanged |
| `ensure.sh` creates `catalog_user` with `catalog_db` and `order_user` with `order_db` on every sync once their passwords exist (each database owned by its role, `CONNECT` revoked from `PUBLIC`) | `deploy/postgres/ensure.sh` | Done: both databases exist, empty |
| `cloudshell-secrets.sh` generates `catalog-db-password` and `order-db-password` | `aws/cloudshell-secrets.sh` | Done |
| `render-env.sh` writes `catalog-service.env` and `order-service.env` with `PUBLIC_URL`, `AUTH_INTERNAL_URL` and `DATABASE_URL` (left out while the password is missing), and both passwords into `postgres.env` | `deploy/bin/render-env.sh` | Needs the token and the internal URLs |
| The nightly `pg_dumpall --clean --if-exists` covers the whole cluster, every database and role, at 20:30 UTC (02:00 IST), under the host lock | `deploy/bin/backup.sh`, the cron entry in the stack's user-data | Covers `catalog_db` and `order_db` already |
| `restore.sh` stops auth-service, catalog-service and order-service (with `--profile phase2`) around the replay and starts them again | `deploy/bin/restore.sh` | Ready |
| Infra CI renders `deploy/compose.yml` with `--profile phase2` and env files for both services | `.github/workflows/ci.yml` | Ready |
| `set-repo-vars.mjs --phase2` turns on the two service repos | `scripts/set-repo-vars.mjs`, `scripts/lib/common.mjs` (`deploy: "phase2"`) | Needs `--only` |
| CloudFront's default behaviour is CachingDisabled with AllViewer and every method, so `/api/*` passes through uncached with cookies and query strings | `aws/stack.yaml`: `Distribution` | Ready, unchanged |
| Postgres runs with `max_connections=40`; service-kit pools open at most 5 connections each | `deploy/compose.yml`, `packages/service-kit/src/db.ts` | Enough: three pools of 5, plus backup and psql |

Still missing, and added in [Infra changes](#infra-changes): the `internal-api-token` secret and its env lines, the
internal URLs for the zones and order-service, the services' heap and readiness healthcheck, `t4g.medium` in the
stack, `--only` in `set-repo-vars.mjs`, and the backend smoke checks.

Not changing: no new AWS resources, IAM policies, security-group rules, CloudFront behaviours or Run Command
documents. The Caddyfile and `scripts/check-routes.mjs` stay as they are (web-kit's `SERVICES` already lists both
services), and so do `deploy-app.yml`, `sync-host.yml`, `stack-deploy.yml` and the services' `deploy.yml` files.

## Production topology after the cut-over

```mermaid
flowchart LR
  browser[Browser] --> cf[CloudFront] --> caddy["Caddy :80"]
  caddy -- "/api/auth/*" --> auth[auth-service]
  caddy -- "/api/catalog/*" --> catalog[catalog-service]
  caddy -- "/api/orders/*" --> orders[order-service]
  caddy -- "every other path" --> zones["storefront, checkout,<br/>account, admin"]
  zones -- "AUTH_INTERNAL_URL" --> auth
  zones -- "CATALOG_INTERNAL_URL" --> catalog
  zones -- "ORDER_INTERNAL_URL" --> orders
  orders -- "CATALOG_INTERNAL_URL<br/>batch reads, /internal/* with X-Internal-Token" --> catalog
  catalog -- "AUTH_INTERNAL_URL" --> auth
  orders -- "AUTH_INTERNAL_URL" --> auth
  catalog --> catalogdb[("catalog_db")]
  orders --> orderdb[("order_db")]
```

- Server-side calls between apps use the compose network (`http://<service>:4000`), never CloudFront or Caddy. The
  zones use web-kit's `catalogFetch` for public catalog reads and `serviceFetch` for everything personal or admin
  ([integration.md](integration.md)).
- `/internal/*` and `/readyz` exist only at the services' app roots, which Caddy never forwards to. From the internet a
  root `/internal/...` or `/readyz` lands on the storefront (its 404 page), and `/api/catalog/internal/...` reaches
  catalog-service, where nothing is mounted, so it answers 404. A catalog-service test asserts that, and after step 6
  so does smoke.
- CloudFront caches nothing under `/api/*`. The header catalog-service sends on public reads,
  `Cache-Control: public, max-age=30, stale-while-revalidate=60`, only matters to the zones' fetch cache and to
  browsers.

Configuration the backend adds or touches in production ([../contracts.md](../contracts.md#3-environment-variables) §3
and [../env-matrix.md](../env-matrix.md) get the same rows):

| Variable | Containers | Production value | Source |
|---|---|---|---|
| `CATALOG_INTERNAL_URL` (new) | storefront, checkout, account, admin, order-service | `http://catalog-service:4000` (locally `http://localhost:4001`) | `render-env.sh`, fixed |
| `ORDER_INTERNAL_URL` (new) | storefront, checkout, account, admin | `http://order-service:4000` (locally `http://localhost:4002`) | `render-env.sh`, fixed |
| `INTERNAL_API_TOKEN` (new) | catalog-service, order-service | 64 hex characters, the same value in both. At least 32 characters, required in production | SSM `internal-api-token` |
| `DEMO_ORDERS_ENABLED` (new) | order-service | Never set (it is `true` only in dev and CI) | — |
| `DATABASE_URL` | catalog-service, order-service | `postgres://catalog_user:<pw>@postgres:5432/catalog_db`, `postgres://order_user:<pw>@postgres:5432/order_db` | SSM `catalog-db-password`, `order-db-password` |
| `AUTH_INTERNAL_URL`, `PUBLIC_URL` | every app | `http://auth-service:4000`, `https://dXXXX.cloudfront.net` | `render-env.sh`, SSM `public-url` |
| `NODE_ENV`, `PORT`, `LOG_LEVEL`, `NODE_OPTIONS` | catalog-service, order-service | `production`, `4000`, `info`, `--max-old-space-size=80` | `deploy/compose.yml` |
| `GIT_SHA` | every app | the commit | the image |

The zones' env schemas require `CATALOG_INTERNAL_URL` and `ORDER_INTERNAL_URL` in production, so a zone missing one
fails its start-up check and deploy.sh rolls it back. web-kit also throws in production when they're unset, instead of
falling back to localhost. Today storefront, account and admin already refuse to start without `AUTH_INTERNAL_URL` in
production, but checkout (`zones/checkout/lib/env.ts` and `instrumentation.ts`) falls back to localhost with a
warning. B5 makes checkout strict too, for all four URLs: `PUBLIC_URL`, `AUTH_INTERNAL_URL`, `CATALOG_INTERNAL_URL` and
`ORDER_INTERNAL_URL` ([integration.md](integration.md#zone-env)).

## Infra changes

| File | Change | When |
|---|---|---|
| `aws/cloudshell-secrets.sh` | Generate `internal-api-token` | B1b |
| `deploy/bin/render-env.sh` | `INTERNAL_API_TOKEN` for both services (written when present, never required); `CATALOG_INTERNAL_URL` for order-service; `CATALOG_INTERNAL_URL` and `ORDER_INTERNAL_URL` for the four zones | B1b |
| `deploy/compose.yml` | Services: `--max-old-space-size=80` at `mem_limit: 128m`, healthcheck on `/readyz` | B1b |
| `aws/stack.yaml` | `t4g.medium` in `InstanceType`'s `AllowedValues`, the documented fallback (paid plan only) | B1b |
| `scripts/set-repo-vars.mjs` | `--only <repo,...>` | B1b |
| `.github/workflows/smoke.yml` | Backend checks | Step 6 |
| `e2e/tests/routing.spec.ts` | The services' health tests stop skipping on non-local runs | Step 6 |
| `deploy/compose.yml`, `deploy/bin/lib.sh`, `deploy/bin/deploy.sh`, `deploy/bin/restore.sh`, `.github/workflows/ci.yml` | Retire the `phase2` profile | Step 6 |

The B1b changes go in one nextshop-infra PR, and infra CI (cfn-lint, shellcheck, caddy validate, compose config,
actionlint, the routes contract) must pass. Merging it changes `deploy/**`, which starts sync-host, so run step 1
before merging.

### `aws/cloudshell-secrets.sh`

Add one generated value after `order-db-password`:

```bash
generate internal-api-token "Token for order-service calls to catalog-service /internal (INTERNAL_API_TOKEN)" \
  "openssl rand -hex 32" \
  "after replacing it, run sync-host and recreate catalog-service and order-service back to back"
```

- `openssl rand -hex 32` gives 64 hex characters: above the services' 32-character minimum, and free of the quotes and
  newlines render-env refuses.
- Re-runs keep the value; `--overwrite` offers to replace it, which is the [rotation](#rotate-the-internal-api-token)
  path.
- Mention the token in the header comment's list of generated values.

### `deploy/bin/render-env.sh`

```bash
  # require ..., the better-auth-secret length check and the Google pair check (unchanged)
  local public_url=${PARAM[public-url]} auth_internal_url=http://auth-service:4000
  local catalog_internal_url=http://catalog-service:4000 order_internal_url=http://order-service:4000
  [[ $public_url == https://* ]] || log "warning: public-url ($public_url) is not https"
  # Not require-d: a missing token must never stop a host sync (sync.sh runs this under set -e). The services' env
  # validation refuses to start in production without it, so only their deploys fail, and deploy.sh rolls them back.
  local internal_api_token
  internal_api_token=$(param internal-api-token)
  [ "${#internal_api_token}" -ge 32 ] ||
    log "warning: internal-api-token is missing or under 32 characters; catalog-service and order-service won't start"

  install -d -m 0700 "$ENV_DIR"

  # write_env auth-service ... (unchanged)

  local zone
  for zone in storefront checkout account admin; do
    write_env "$zone" \
      "PUBLIC_URL=$public_url" \
      "AUTH_INTERNAL_URL=$auth_internal_url" \
      "CATALOG_INTERNAL_URL=$catalog_internal_url" \
      "ORDER_INTERNAL_URL=$order_internal_url"
  done

  write_env catalog-service \
    "PUBLIC_URL=$public_url" \
    "AUTH_INTERNAL_URL=$auth_internal_url" \
    "DATABASE_URL=$(database_url catalog_user catalog_db catalog-db-password)" \
    "INTERNAL_API_TOKEN=$(param internal-api-token)"
  write_env order-service \
    "PUBLIC_URL=$public_url" \
    "AUTH_INTERNAL_URL=$auth_internal_url" \
    "CATALOG_INTERNAL_URL=$catalog_internal_url" \
    "DATABASE_URL=$(database_url order_user order_db order-db-password)" \
    "INTERNAL_API_TOKEN=$(param internal-api-token)"
```

Rules:

- Never `require` the token. `write_env` already leaves out empty values, as it does for `DATABASE_URL`, so a missing
  token is simply not written.
- Never write `DEMO_ORDERS_ENABLED`, so production never mounts `POST /api/orders/demo-orders`.
- The internal URLs are fixed compose-network names; none of them comes from SSM.
- Writing the zone URLs early is harmless: the Phase 1 zones ignore them, and a zone container only picks them up
  when it is next recreated, which is its cut-over deploy.

After a sync, the run's host output shows (timestamps left out):

```
nextshop: storefront.env: PUBLIC_URL AUTH_INTERNAL_URL CATALOG_INTERNAL_URL ORDER_INTERNAL_URL
nextshop: checkout.env: PUBLIC_URL AUTH_INTERNAL_URL CATALOG_INTERNAL_URL ORDER_INTERNAL_URL
nextshop: account.env: PUBLIC_URL AUTH_INTERNAL_URL CATALOG_INTERNAL_URL ORDER_INTERNAL_URL
nextshop: admin.env: PUBLIC_URL AUTH_INTERNAL_URL CATALOG_INTERNAL_URL ORDER_INTERNAL_URL
nextshop: catalog-service.env: PUBLIC_URL AUTH_INTERNAL_URL DATABASE_URL INTERNAL_API_TOKEN
nextshop: order-service.env: PUBLIC_URL AUTH_INTERNAL_URL CATALOG_INTERNAL_URL DATABASE_URL INTERNAL_API_TOKEN
```

### `deploy/compose.yml`

```yaml
x-phase2-service: &phase2-service
  <<: *node-app
  profiles: [phase2] # retired in step 6
  environment:
    NODE_ENV: production
    PORT: "4000"
    LOG_LEVEL: info
    NODE_OPTIONS: --max-old-space-size=80 # 62.5% of the 128m cap
  depends_on:
    postgres:
      condition: service_healthy
    auth-service:
      condition: service_healthy
  mem_limit: 128m
  healthcheck:
    <<: *healthcheck
    # /readyz (service root, never routed by Caddy): migrations are done and SELECT 1 on the service's own database
    # answered within 2 s. deploy.sh's --wait therefore means "migrated and connected".
    test: ["CMD", "node", "-e", "fetch('http://127.0.0.1:4000/readyz',{signal:AbortSignal.timeout(4000)}).then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
```

- Update the header comment's memory line: caddy 64m + postgres 384m + auth 192m + 4 zones × 256m = 1664 MiB, and
  catalog and order add 2 × 128m, 1920 MiB in all.
- The compose healthcheck replaces the image's `HEALTHCHECK`, which can stay on `/healthz` (it only matters to a bare
  `docker run`).
- `depends_on` stays as it is. deploy.sh runs `up --no-deps`, so it only matters to a manual `up` without `--no-deps`.
  Don't add one from order-service to catalog-service: `--no-deps` ignores it, and so does Docker when it restarts
  containers after a reboot. While catalog-service is away, order-service's calls to it fail with a 503 (`busy` for
  place-order) and work again once it's back.
- auth-service keeps its `/healthz` healthcheck, and the zones keep 256m with a 160 MB heap.

### `aws/stack.yaml`

```yaml
  InstanceType:
    Type: String
    Default: t4g.small
    AllowedValues: [t4g.small, t4g.medium, t3.small]
    Description: >-
      t4g.small is arm64, like the images CI builds. t4g.medium (arm64, 4 GiB) is the fallback when the 2 GiB host runs
      short of memory; it needs the paid plan (docs/backend/deployment.md). t3.small (x86_64) also needs an x86_64 AmiId
      and amd64 images.
```

This changes no resource and no parameter value. After merging, run stack-deploy; if it reports **No changes** (only a
parameter's allowed values differ), that's expected. [Switch to t4g.medium](#switch-to-t4gmedium) uploads the
template together with the new value anyway.

### `scripts/set-repo-vars.mjs`

`--only <list>` narrows the repos the script touches.

- The candidate set stays as it is: repos with `deploy: true`, plus those with `deploy: "phase2"` when `--phase2` is
  given.
- `--only` takes comma-separated names in any spelling `selectRepos()` in `scripts/lib/common.mjs` accepts
  (`storefront`, `nextshop-storefront`, `zones/storefront`), the way `repos.mjs` and `lock-sync.mjs` do.
- A name outside the candidate set is a usage error (exit 2) that lists the allowed names: a kit, nextshop-infra, or a
  phase2 repo without `--phase2`.
- Without `--only` nothing changes. The "first deploy order" hint prints only without `--only`.
- The usage text and the row in `scripts/README.md` mention `--only`.

```js
const usage = `
Usage: node scripts/set-repo-vars.mjs [--dry-run] [--phase2] [--only <repo,...>] [--disable]
...
  --only <list>  Only these repos, out of the set above ("storefront,checkout", or "catalog-service" with --phase2).
`;
// ...
    options: {
      phase2: { type: "boolean", default: false },
      only: { type: "string" },
      disable: { type: "boolean", default: false },
    },
// ...
  const candidates = REPOS.filter((repo) => repo.deploy === true || (values.phase2 && repo.deploy === "phase2"));
  const repos = selectRepos(candidates, values.only?.split(","));
```

The runbook uses it four times:

```sh
node scripts/set-repo-vars.mjs --only storefront,checkout,account,admin --disable   # step 0
node scripts/set-repo-vars.mjs --only catalog-service --phase2                       # step 3
node scripts/set-repo-vars.mjs --only order-service --phase2                         # step 4
node scripts/set-repo-vars.mjs --only storefront,checkout,account,admin             # step 5
```

### After the cut-over (step 6)

**`.github/workflows/smoke.yml`** gets an optional method argument and the backend checks. Add them only after the
cut-over: before the services exist, every `/api/catalog` and `/api/orders` path answers 502, and the daily run would
fail.

```bash
check() { # check <path> <status> [<redirect path prefix>] [<method>]
  local path=$1 want=$2 redirect=${3:-} method=${4:-GET} out code location
  out=$(curl -sS -X "$method" -o /dev/null -w '%{http_code} %{redirect_url}' --max-time 20 --retry 2 --retry-all-errors "$base$path" || echo "000 ")
  # ... the rest unchanged
}
check / 200
check /cart 200
check /account 307 /login
check /admin/login 200
check /api/auth/ok 200
# Backend
check /api/catalog/healthz 200
check /api/orders/healthz 200
check /api/catalog/products/1 200          # reads catalog_db
check /api/catalog/admin/products 401      # requireAdmin, no session
check /api/orders/admin/orders 401
check /api/catalog/internal/stock/reservations/00000000-0000-0000-0000-000000000000/release 404 "" POST
```

- The internal check must stay a bodiless `POST` with no cookie and no `Origin`. That passes `requireJson` and
  `requireSameOrigin`, so the 404 really means nothing is mounted under `/api/catalog/internal`; a misplaced internal
  router would answer 401 `internal_unauthorized` instead.
- `/api/catalog/products/1` answers 200 for an active or archived product. Never set product 1 to `draft`.

**`e2e/tests/routing.spec.ts`**: delete this line from the services' health tests, so they run against production too:

```ts
test.skip(!isLocalRun(), "catalog and order services are deployed in Phase 2");
```

**Retire the `phase2` profile.** Its job, keeping the skeletons from starting, is done, and without it `dc ps`,
`dc logs` and `dc exec` see the services with no extra flag.

- `deploy/compose.yml`: delete `profiles: [phase2]`, rename the anchor `x-phase2-service` to `x-backend-service`, and
  drop the "Phase 2: deployed only when explicitly named" comment.
- `deploy/bin/lib.sh`: delete `PHASE2_APPS`.
- `deploy/bin/deploy.sh`: delete the `profile` array and its uses.
- `deploy/bin/restore.sh`: replace `compose_all` with `compose`.
- `.github/workflows/ci.yml`: drop `--profile phase2` from the compose config check.

Nothing restarts: sync never recreates app containers, and running containers keep their configuration.
`set-repo-vars.mjs` keeps `--phase2`, which groups repo variables, not containers. Pausing every deploy after go-live
is `node scripts/set-repo-vars.mjs --phase2 --disable`.

### Docs updated alongside

| Doc | Change | With |
|---|---|---|
| `docs/contracts.md` | §3: the new variables (table above) | B1b, or B4 if B1b hasn't merged yet |
| `docs/env-matrix.md` | The new variables (table above), the services' `NODE_OPTIONS` at 80, `internal-api-token` in the SSM table | B1b |
| `docs/deploy.md` | §3: `internal-api-token`. §7: `--only`. §11: the production Playwright command gets `--grep @prod` ([Production e2e policy](#production-e2e-policy)) | B1b, §11 in B7 |
| `docs/runbooks.md` | Check memory: heap 80. Check health: the service paths. Pause deploys: `--phase2`, `--only`. A new "Rotate the internal API token" section, from [Operations](#rotate-the-internal-api-token) | B1b, B7 |
| `scripts/README.md` | The `set-repo-vars.mjs` row: `--only` | B1b |
| `deploy/README.md` | The services' readiness healthcheck; no `phase2` profile after step 6 | B7 |
| `docs/architecture.md` | The memory paragraph and the Phase 2 section: the services are live | B7 |
| `README.md` (workspace root) | catalog-service and order-service are no longer skeletons | B7 |

## What the service images must do

A deploy only works if the services behave like this (B1 to B3; the details are in [api.md](api.md) and
[database.md](database.md)):

1. **Health and readiness.** `/healthz` and `/api/<svc>/healthz` stay static and report `GIT_SHA`: deploy-app checks
   the SHA through CloudFront. service-kit's `readinessRouter()` mounts `GET /readyz` at the app root: 200 when
   `SELECT 1` on the service's own pool answers within 2 s, 503 otherwise. It never calls auth-service or the other
   service, so one service's outage can't mark the other unhealthy. service-kit's `isHealthCheck` (the request
   logger's default ignore list) matches `/readyz` as well as `/healthz`: the healthcheck calls it every 10 s, which
   would otherwise mean 8,640 log lines a day per service.
2. **Start-up order** in `src/index.ts`: validate the env, migrate, listen, then (order-service) start the reconciler.
   The env check fails in production without an `INTERNAL_API_TOKEN` of at least 32 characters, and in order-service
   without `CATALOG_INTERNAL_URL`. A failed migration logs a fatal line and exits 1, like auth-service's
   `migrateOrExit`: the container never turns healthy and deploy.sh puts the previous tag back.
3. **Shutdown.** `onShutdown`'s cleanup stops order-service's reconciler timer and ends the pool, so `docker stop`'s
   10-second drain is enough.
4. **Migrations ship in the image.** The Dockerfile's runtime stage copies `migrations/`, including
   `meta/_journal.json`. Nothing reads web-kit at runtime: the catalog seed is SQL in that folder.
5. **Internal routes at the root.** catalog-service mounts `app.use("/internal", internalAuth(), internalRouter)` at
   the app root, and nothing under `/api/catalog/internal`.
6. **No heavy one-off processes.** Everything in a container shares its 128m cap. Never run seeds or scripts there
   with `docker compose exec`; tiny probes such as `printenv` are fine.

## Memory budget

The t4g.small has 2 GiB of RAM and a 2 GB swapfile (swappiness 10). The caps add up to more than what's left after
the kernel, Docker and the SSM agent. They're ceilings, not reservations: real usage is lower, and swap absorbs a rare
overlap.

| Container | `mem_limit` | Node heap (`--max-old-space-size`) | Heap / cap |
|---|---|---|---|
| caddy | 64m | — | — |
| postgres (`shared_buffers=64MB`, `max_connections=40`, `work_mem=4MB`) | 384m | — | — |
| auth-service | 192m | 128 | 67% |
| storefront, checkout, account, admin | 256m each, 1024m together | 160 | 62.5% |
| catalog-service | 128m | 80 (was 96) | 62.5% |
| order-service | 128m | 80 (was 96) | 62.5% |
| **Total** | **1920 MiB** | | |

**The heap rule.** Keep the heap at 60–65% of the cap ([../runbooks.md](../runbooks.md#check-memory)). The rest is
V8's young generation and code, native buffers (pg, sockets) and the healthcheck's short-lived `node` process, which
counts against the same cap. With the heap allowed to fill most of the cap, a burst ends in the kernel OOM-killing the
container (no drain, in-flight requests fail) instead of the GC working harder. The old setting, 96 at 128m, was 75%.

Change `mem_limit` and `--max-old-space-size` together in `deploy/compose.yml`, push, let sync-host ship it, then
recreate the container: `sudo /opt/nextshop/bin/deploy.sh <app> <its current tag>` (compose recreates it because its
configuration changed).

**Acceptance (B7).** Right after the step 5 production e2e run, and again about 24 hours later, in a host shell:

```sh
docker stats --no-stream --format 'table {{.Name}}\t{{.MemUsage}}\t{{.MemPerc}}'
docker inspect --format '{{.Name}} oom={{.State.OOMKilled}} restarts={{.RestartCount}}' $(docker ps -aq)
free -m
```

The host report at the end of every **sync-host** run prints the same numbers (with `oom_killed=` for `oom=`), so a
sync-host run is enough; by hand it's `sudo bash /opt/nextshop/bin/report.sh`.

It passes when every container shows `oom=false` and `restarts=0` and sits below 90% of its cap (a cgroup never lets a
container exceed its cap, so "under the cap" means not pinned against it). Record the numbers in the B7 PR.

**When the numbers say otherwise:**

| Finding | Change | Total of the caps |
|---|---|---|
| catalog-service or order-service above 100 MiB after e2e, or OOM-killed | That service: `mem_limit: 160m`, `--max-old-space-size=96` | 1952 MiB for one, 1984 MiB for both |
| Swap keeps growing in `free -m` and pages slow down | Zones: `mem_limit: 224m`, `--max-old-space-size=140` | 1792 MiB (1856 MiB with both services at 160m) |
| Still swapping after the zone trim | [Switch to t4g.medium](#switch-to-t4gmedium), which needs the paid plan | Unchanged |

The healthcheck's `node -e "fetch(...)"` starts a second V8 inside the container every 10 s. If a service sits close
to its cap, busybox's `wget -q -T 4 -O /dev/null http://127.0.0.1:4000/readyz` (part of `node:24-alpine`; it exits 1
on a non-2xx answer) does the same check far more cheaply. Measure before switching.

### Switch to t4g.medium

The fallback: arm64 like the t4g.small, 4 GiB of RAM, the same AMI. Two things must be true first:

- **The account is on the paid plan.** t4g.medium isn't Free Plan eligible: on a Free Plan account EC2 accepts only
  t3.micro, t3.small, t4g.micro, t4g.small, c7i-flex.large and m7i-flex.large, so the update fails. Upgrade first
  (Billing console → **Upgrade plan**); unused credits keep applying ([../aws-cost.md](../aws-cost.md#the-free-plan)).
- **The B1b template is on `main`**, with `t4g.medium` in `InstanceType`'s `AllowedValues`.

1. **CloudFormation → the `nextshop` stack → Update stack → Make a direct update → Replace existing template** →
   upload `aws/stack.yaml` from `main` → **Next**.
2. Set `InstanceType` to `t4g.medium` and leave every other parameter as it is (`OriginVerifySecret` keeps its existing
   value). If you'll keep the larger instance, raise `MonthlyBudgetUsd` here too.
3. **Next → Next**, tick the IAM acknowledgement, and check the change preview: `Instance` must show **Modify** with
   Replacement **False**. If it says True, cancel. Then **Submit**.
4. The instance stops and starts: about 2–5 minutes without the site. The Elastic IP, the data volume and the
   CloudFront origin stay, and the containers come back on their own (`restart: unless-stopped`).
5. Check: `free -m` shows about 3.8 GiB, `dc ps` shows every container healthy, and smoke is green.

Keep the caps as they are on the bigger instance; they stop any one app from starving the others. To go back, repeat
with **Use existing template** and `t4g.small`. Costs are under [Cost impact](#cost-impact).

## Migrations during deploys

**What happens in a deploy.**

1. drizzle-kit writes each migration's SQL into `migrations/` (with `meta/_journal.json`). It is committed, reviewed
   and copied into the image. The catalog seed is one of them, a custom migration ([database.md](database.md)).
2. deploy.sh pulls the image, records the tag and runs `compose up --no-deps --wait --wait-timeout 180`. Compose stops
   the old container (SIGTERM, a 10-second drain) and starts the new one. Caddy retries the upstream for 10 s while it
   starts; the zones' server calls go straight to the container, so they fail for those few seconds.
3. Before listening, the service runs service-kit's `migrate()`. It waits for Postgres (on transient connection errors
   only), takes a session-level advisory lock named after the service, and refuses to start if an unapplied journal
   entry is older than the newest applied one (Drizzle would silently skip it). Then it runs Drizzle's migrator, which
   applies every pending migration in **one transaction**, and releases the lock.
4. On success it listens, `/readyz` turns healthy and `--wait` returns. On failure the transaction rolls back (all the
   DDL here is transactional: statuses are text with CHECK constraints, never enums), the process exits 1, and
   deploy.sh puts the previous tag back on the unchanged schema.

Migrations must run in seconds: service-kit pools set a 10-second `statement_timeout`, the healthcheck allows a
60-second start period, and deploy.sh waits at most 180 s. Plain `CREATE INDEX` is fine at this size;
`CREATE INDEX CONCURRENTLY` can't run inside the migration transaction.

**Image rollback vs schema.** Rolling back an image never rolls back the schema. The previous image's `migrate()`
finds applied migrations that aren't in its journal, which is allowed, and runs nothing. So every release must leave
the schema usable by the image before it. That's the expand/contract rule:

| Change | First release (expand) | A later release (contract) |
|---|---|---|
| New table, new nullable column, column with a constant default, new index | Ship it with the code that uses it | — |
| Column becomes `NOT NULL` | Add it nullable, backfill, make every writer set it | `SET NOT NULL` |
| Rename a column or table | Add the new one, write both, read the new one | Drop the old one |
| Drop a column or table | Stop reading and writing it | `DROP` it |
| Widen a CHECK (a new status, reason or method) | Widen it; deploy the readers that understand the value before the writers that produce it | — |
| Narrow a CHECK | Stop writing the value, migrate existing rows | Narrow it |

- A contract migration ships at least one release after the code that stopped using what it removes, so the image
  you'd roll back to doesn't need it either.
- The same rule covers the API between apps: web-kit must accept a new field or value before a service sends it.
- Never edit or delete a migration that has run anywhere; fix forward with a new one. A taxonomy change is a web-kit
  release plus a catalog migration.
- Never merge migrations out of order. If two branches generated migrations, the one merged second regenerates after
  rebasing, so its journal entry is the newest. Each service's CI runs `drizzle-kit check` and fails if
  `drizzle-kit generate` would write a new file; the out-of-order check at start-up is the last guard.

**Backups.** There are no per-deploy dumps: calling `backup.sh` from deploy.sh would wait up to 900 s on the host lock
deploy.sh already holds, and no script restores a single-database dump.

- The nightly `pg_dumpall` to S3 (20:30 UTC, kept 30 days) is the backstop.
- Before a release that carries a contract (destructive) migration, take one by hand in a host shell:
  `sudo /opt/nextshop/bin/backup.sh`. It writes today's key; S3 versioning keeps the earlier upload of the same day.
- `restore.sh` rewinds auth_db, catalog_db and order_db together. Orders, sign-ups and sessions since the dump are
  gone, and auth-service, catalog-service and order-service are down for about a minute. It's a last resort, after
  rolling back the image ([../runbooks.md](../runbooks.md#restore-a-backup)).
- After a restore, the services re-run on start any migration newer than the dump.
- `pg_dumpall` dumps the databases one after another, not as one snapshot. An order placed in the seconds between the
  catalog_db and order_db dumps can come back without its reservation. At 02:00 IST with a handful of users that's
  accepted; after a restore, compare the newest orders with `stock_reservations` if in doubt.

## Rollout runbook

**Host shell** means: Session Manager, `sudo -i`, `cd /opt/nextshop`, and the `dc` alias from
[../runbooks.md](../runbooks.md#open-a-shell-on-the-host). Until step 6 retires the `phase2` profile, `dc` commands
that name catalog-service or order-service add `--profile phase2`.

### Step 0: pause the zones' deploys

Every push to a zone's `main` deploys that zone, so an API-backed zone would ship before the secret and the services
exist. `DEPLOY_ENABLED=false` also skips `workflow_dispatch`.

```sh
node scripts/set-repo-vars.mjs --only storefront,checkout,account,admin --disable --dry-run
node scripts/set-repo-vars.mjs --only storefront,checkout,account,admin --disable
for repo in storefront checkout account admin; do
  gh variable list -R "dmitra088/nextshop-$repo" | grep DEPLOY_ENABLED
done
```

Each line shows `DEPLOY_ENABLED  false`. Until step 5:

- B5 work stays on PR branches. The web-kit 0.2.0 bump (`node scripts/bump-kit.mjs web-kit 0.2.0`) is committed on
  those branches, never on `main`.
- `node scripts/bump-kit.mjs service-kit 0.2.0` also pins auth-service, because it updates every consumer. Commit it
  for catalog-service and order-service only. Undo it in auth-service
  (`git -C services/auth-service restore package.json package-lock.json`), or commit it there on its own as a
  deliberate auth-service release: auth-service deploys on every push to `main`, and it keeps its Better Auth migrate
  either way.
- A zone hotfix during the freeze: merge it, run `node scripts/set-repo-vars.mjs --only <zone>` (`--only` comes with
  B1b; without it the script turns on all five deployable repos), dispatch its deploy, then run
  `--only <zone> --disable` again. Not for the storefront: its `main` already reads catalog-service, so it can't start
  in production before catalog-service is deployed and B1b's render-env change writes `CATALOG_INTERNAL_URL`.
- If [../deploy.md](../deploy.md#7-turn-on-deploys) step 7 runs after this step, it turns the zones back on: repeat
  step 0.

### Step 1: create the internal API token

In CloudShell (region ap-south-1), upload `aws/cloudshell-secrets.sh` from the B1b branch and run
`bash cloudshell-secrets.sh`. Existing values are kept, and it prints `wrote   /nextshop/prod/internal-api-token`. The
same without the script (without `--overwrite` it fails if the parameter exists, so it can't replace a live token):

```sh
aws ssm put-parameter --name /nextshop/prod/internal-api-token --type SecureString \
  --description "Token for order-service calls to catalog-service /internal (INTERNAL_API_TOKEN)" \
  --value "$(openssl rand -hex 32)"
aws ssm describe-parameters --parameter-filters Key=Name,Values=/nextshop/prod/internal-api-token \
  --query 'Parameters[0].[Name,Type]' --output text     # /nextshop/prod/internal-api-token  SecureString
```

### Step 2: merge the deploy changes and sync the host

1. Merge the B1b PR. It touches `deploy/**`, so sync-host starts by itself.
2. In the sync-host run, open **host output** and compare render-env's lines with the
   [expected output](#deploybinrender-envsh): `INTERNAL_API_TOKEN` in both service files, both URLs in every zone file,
   and no `internal-api-token` warning.
3. A missing `INTERNAL_API_TOKEN` means step 1 didn't happen or ran in another region. Fix it, then **Actions →
   sync-host → Run workflow**.
4. Nothing restarts. Sync never recreates app containers, the services aren't running yet, and the zones pick up the
   new keys at their cut-over deploy.
5. Run **stack-deploy** for the `InstanceType` edit whenever convenient; **No changes** is fine.

### Step 3: deploy catalog-service

Needs step 2 done, B1 released, and B2 merged on catalog-service's `main` with CI green (the migrations,
`drizzle-kit check`, the parity tests and the openapi snapshot). From your PC:

```sh
node scripts/set-repo-vars.mjs --only catalog-service --phase2
url=$(gh workflow run deploy.yml -R dmitra088/nextshop-catalog-service --ref main 2>&1 | grep -o 'https://[^ ]*/actions/runs/[0-9]*')
gh run watch "${url##*/}" -R dmitra088/nextshop-catalog-service --exit-status
```

The first start creates the schema and runs the seed migration under `migrate()`'s lock, then turns healthy on
`/readyz`; deploy-app then checks `/api/catalog/healthz` through CloudFront for the commit. Verify:

```sh
curl -s https://dXXXX.cloudfront.net/api/catalog/healthz      # {"ok":true,"service":"catalog-service","sha":"…"}
curl -s https://dXXXX.cloudfront.net/api/catalog/products | grep -o '"total":[0-9]*'              # "total":72
curl -s -o /dev/null -w '%{http_code}\n' https://dXXXX.cloudfront.net/api/catalog/products/1       # 200
curl -s -o /dev/null -w '%{http_code}\n' https://dXXXX.cloudfront.net/api/catalog/admin/products   # 401
# 404: nothing is mounted under /api/catalog/internal
curl -s -o /dev/null -w '%{http_code}\n' -X POST \
  https://dXXXX.cloudfront.net/api/catalog/internal/stock/reservations/00000000-0000-0000-0000-000000000000/release
```

In a host shell, `dc --profile phase2 logs --tail 50 catalog-service` shows the applied migrations, including the
seed, and the listening line.

If the deploy fails, the run prints the container's last 80 log lines and, on this first deploy, deploy.sh removes the
container. The usual causes are a missing `INTERNAL_API_TOKEN` (steps 1–2) or a failing migration. Fix it and push to
catalog-service's `main`: from now on every push deploys.

### Step 4: deploy order-service

Needs B3 merged on order-service's `main` with CI green, including the two-user ownership tests.

```sh
node scripts/set-repo-vars.mjs --only order-service --phase2
url=$(gh workflow run deploy.yml -R dmitra088/nextshop-order-service --ref main 2>&1 | grep -o 'https://[^ ]*/actions/runs/[0-9]*')
gh run watch "${url##*/}" -R dmitra088/nextshop-order-service --exit-status
```

Verify from your PC:

```sh
curl -s https://dXXXX.cloudfront.net/api/orders/healthz        # {"ok":true,"service":"order-service","sha":"…"}
curl -s -o /dev/null -w '%{http_code}\n' https://dXXXX.cloudfront.net/api/orders/cart     # 401: signed out
# Public guest-cart pricing goes through order-service to catalog-service's batch read:
curl -s -X POST -H 'content-type: application/json' -d '{"lines":[{"productId":"1","qty":1}]}' \
  https://dXXXX.cloudfront.net/api/orders/cart/price | grep -o '"subtotalCents":[0-9]*'
```

Then, in a host shell, check that both containers run with the same token, without printing it:

```sh
for s in catalog-service order-service; do
  dc --profile phase2 exec -T "$s" printenv INTERNAL_API_TOKEN | sha256sum
done
docker stats --no-stream
```

The two hashes must be identical. The first real reservation in step 5 proves the rest.

### Step 5: zone cut-over window

All four zones switch together, and they roll back together. Rolling a single zone back to its Phase 1 tag is not
supported: cart and order state would split between cookies and order_db. The services stay deployed either way;
they're additive.

**5.1 Go or no-go**, the day before:

- web-kit 0.2.0 is published, and each zone's B5 PR pins it exactly and is green.
- The B6 suite is green locally with the four PR branches and the deployed service commits, and in one `e2e.yml` run
  dispatched with `branch=feat/b5-zones`.
- Steps 3 and 4 are verified, and `dc --profile phase2 ps` shows both services healthy.
- All four zone env files have the new URLs: in a host shell,
  `grep -L ORDER_INTERNAL_URL /srv/nextshop/env/{storefront,checkout,account,admin}.env` prints nothing.
- The e2e shopper exists ([Production e2e policy](#production-e2e-policy)), you have its password and the admin's,
  and Playwright's browser is installed on your PC (`npx playwright install chromium`).
- The testers know the time (about an hour) and what changes for them:
  - Guest carts are kept. A signed-in shopper's `cart` cookie is merged into their account on their next page load,
    then deleted.
  - Order history and wishlists from the Phase 1 cookies don't come across: the `orders` and `wishlist` cookies are
    ignored and expire, and the two sample orders are gone. The wishlist now needs sign-in.
  - Anyone in the middle of checkout goes back to the payment step once (their `checkout` cookie has no `checkoutId`
    yet).
  - Product and cart pages show real stock: "Only N left", "Out of stock", "No longer available".

**5.2 Record the zone tags** in a host shell, and copy the four lines into the cut-over notes:

```sh
grep -E '^(STOREFRONT|CHECKOUT|ACCOUNT|ADMIN)_TAG=' /srv/nextshop/images.env | tee /root/cutover-tags.txt
```

Cross-check from your PC: each zone's health `sha` is its tag without `sha-`.

```sh
for p in /healthz /checkout-static/healthz /account-static/healthz /admin-static/healthz; do
  curl -s "https://dXXXX.cloudfront.net$p"; echo
done
```

ECR keeps each app's last 5 images and the cut-over adds one per zone, so the recorded images stay available.

**5.3 Merge the four zone PRs.** Deploys are off, so each merge's Deploy run skips its job. Wait until all four skipped
runs have appeared, so a late push event can't start a second deploy once the zones are back on.

**5.4 Turn the zones on and deploy all four at once:**

```sh
node scripts/set-repo-vars.mjs --only storefront,checkout,account,admin
declare -A run
for repo in storefront checkout account admin; do
  url=$(gh workflow run deploy.yml -R "dmitra088/nextshop-$repo" --ref main 2>&1 | grep -o 'https://[^ ]*/actions/runs/[0-9]*')
  run[$repo]=${url##*/}
done
for repo in storefront checkout account admin; do
  gh run watch "${run[$repo]}" -R "dmitra088/nextshop-$repo" --exit-status || echo "FAILED: $repo"
done
```

The four builds run in parallel (5–10 minutes). The host lock then swaps the containers one at a time, a minute or two
each, so the site runs mixed for a few minutes. If a zone fails its healthcheck, deploy.sh has already put that zone
back on its recorded tag. Re-run that run once if the cause is clearly transient (a runner or registry error);
otherwise roll all four back (5.7).

**5.5 Smoke.**

```sh
url=$(gh workflow run smoke.yml -R dmitra088/nextshop-infra --ref main 2>&1 | grep -o 'https://[^ ]*/actions/runs/[0-9]*')
gh run watch "${url##*/}" -R dmitra088/nextshop-infra --exit-status
```

Then, in a private browser window: the home page's "Popular right now" shows products, a product page has "Add to
cart", and `/cart` prices a guest line.

**5.6 Production e2e subset**, about 5 minutes. It places one order as the e2e shopper and has the admin cancel it.

```sh
export E2E_BASE_URL=https://dXXXX.cloudfront.net E2E_PROD_ORDER=1
read -rp 'e2e shopper email: ' E2E_CUSTOMER_EMAIL; read -rsp 'e2e shopper password: ' E2E_CUSTOMER_PASSWORD; echo
read -rp 'admin email: ' E2E_ADMIN_EMAIL; read -rsp 'admin password: ' E2E_ADMIN_PASSWORD; echo
export E2E_CUSTOMER_EMAIL E2E_CUSTOMER_PASSWORD E2E_ADMIN_EMAIL E2E_ADMIN_PASSWORD
npm run e2e -- --project=desktop --grep @prod
```

If the run stops between placing and cancelling, cancel that order by hand at `/admin/orders`: it's the e2e shopper's
newest order in `processing`.

**5.7 Decide.** All green: the window is over, zone deploys stay on, and every push to a zone's `main` deploys again.
Anything red that isn't an obvious test flake: roll back, decided within 30 minutes of the last deploy finishing.
Don't debug in production with the zones half switched.

Grouped rollback:

1. From your PC: `node scripts/set-repo-vars.mjs --only storefront,checkout,account,admin --disable`.
2. Wait until no zone deploy run is still going. A cancelled run's host command keeps running, and the host lock
   queues your rollback behind it anyway.
3. In a host shell, put the recorded tags back:

   ```sh
   sudo /opt/nextshop/bin/deploy.sh storefront <STOREFRONT_TAG value>
   sudo /opt/nextshop/bin/deploy.sh checkout <CHECKOUT_TAG value>
   sudo /opt/nextshop/bin/deploy.sh account <ACCOUNT_TAG value>
   sudo /opt/nextshop/bin/deploy.sh admin <ADMIN_TAG value>
   ```

   Or straight from the recorded file:

   ```sh
   while IFS='=' read -r var tag; do
     sudo /opt/nextshop/bin/deploy.sh "$(printf '%s' "${var%_TAG}" | tr 'A-Z' 'a-z')" "$tag"
   done < /root/cutover-tags.txt
   ```

4. Run smoke again. The services stay deployed; nothing calls them now.
5. Fix forward on the zones' `main` branches (deploys stay off), get B6 green again, then repeat step 5 from 5.1,
   recording the tags again.

A rollback hides what shoppers did in the window but loses nothing: merged carts and orders placed in the window live
in order_db (with their stock reserved) and come back with the next cut-over.

### Step 6: post-cut-over infra PR

One nextshop-infra PR with the [step 6 changes](#after-the-cut-over-step-6): the backend smoke checks, the e2e skip
removal and the `phase2` profile's retirement, plus the B7 doc updates. After it merges, sync-host runs by itself.

1. Run **smoke** by hand and check the new `ok /api/...` lines.
2. Run the read-only production subset: the step 5.6 command without `E2E_PROD_ORDER` (`unset E2E_PROD_ORDER` first
   if you're in the same shell). The services' health tests now run there too.

B7 is done when smoke is green with the backend checks, the production e2e subset is green, the
[memory acceptance](#memory-budget) passes, and the docs are updated.

## Production e2e policy

Production runs only the Playwright tests tagged `@prod`, with `--project=desktop --grep @prod`. Every other test is
local and CI only. B6 writes and tags the tests ([execution-plan.md](execution-plan.md)).

- **`@prod` tests are read-only**, except the golden-path order:
  - the routing contract: health paths, sign-in redirects, public paths;
  - catalog reads: the home page's popular products, a department listing with filters, search, product 1's page, and
    the taxonomy check (`GET /api/catalog/departments` matches web-kit's `commerce/taxonomy.ts`);
  - a guest cart priced by `POST /api/orders/cart/price` (the guest cart itself is only a cookie);
  - signed-in pages render for the e2e shopper (account overview, orders, returns, addresses, wishlist) and for the
    admin (overview numbers, products, orders, returns);
  - unauthenticated admin APIs answer 401, and `/api/catalog/internal/...` answers 404.
- **The golden-path order** runs on a non-local run only with `E2E_PROD_ORDER=1` and the e2e shopper's and the
  admin's credentials (`E2E_CUSTOMER_EMAIL`, `E2E_CUSTOMER_PASSWORD`, `E2E_ADMIN_EMAIL`, `E2E_ADMIN_PASSWORD`).
  1. Empty the e2e shopper's account cart, so a line left by an earlier failed run isn't ordered.
  2. As a guest, add one unit of an in-stock product (product 1 unless it's out of stock) to the cart.
  3. Sign in as the e2e shopper: the zone proxy merges the cookie into the account cart.
  4. Shipping, payment (card, last 4 `4242`), review, **Place order**; the confirmation shows an order number.
  5. As the admin, open `/admin/orders/<orderNumber>` and cancel the order (`processing → cancelled`), which releases
     the stock. The shopper's `/account/orders` then shows it as cancelled.
- **Never in production:** stock exhaustion, status transitions beyond that one cancel, returns, two-user ownership,
  guest-merge edge cases, anything built on `POST /api/orders/demo-orders` (not mounted there), and screenshots. These
  suites also skip themselves when `isLocalRun()` is false, as a second guard.
- **The e2e shopper** is a password account on the allowlist that only these tests use, never a real tester's
  account. A plus-address on your own mailbox works. Create it once: add it to `customer-allowlist` and recreate
  auth-service ([../runbooks.md](../runbooks.md#let-a-customer-in)), then register at `/register`. Its cancelled
  orders are test data.
- **When:** the full subset with the order in step 5, and after a release that touches checkout or order placement.
  The read-only subset (no `E2E_PROD_ORDER`) can run any time.

## Rollback matrix

| What went wrong | Roll back | How | Data |
|---|---|---|---|
| A service deploy never turns healthy (bad env, failed migration, crash at start) | Automatic | deploy.sh puts the previous tag back (on a first deploy it removes the container), and the run fails with the last 80 log lines | A failed migration batch rolled back with its transaction |
| A service release is healthy but wrong | That service only | `sudo /opt/nextshop/bin/deploy.sh <service> <previous tag>`, then revert the commit, or the next push deploys forward again ([../runbooks.md](../runbooks.md#redeploy-or-roll-back-an-app)) | The schema stays at the newer migration; expand/contract keeps the previous image working on it |
| A service has to come out before the cut-over | That service | `node scripts/set-repo-vars.mjs --only <service> --phase2 --disable`, then `dc --profile phase2 stop <service>` | None: no zone calls it yet |
| The zones fail smoke or the production e2e during the window | All four zones together | [Step 5.7](#step-5-zone-cut-over-window): the recorded tags with deploy.sh; the services stay | Merged carts and window orders stay in order_db, hidden until the next cut-over |
| One zone has a bug after the cut-over was accepted | Fix forward, or that zone to an earlier post-cut-over tag | Push the fix, or `deploy.sh <zone> <post-cut-over tag>` | Never back to a pre-cut-over tag: cart and order state would split |
| A migration committed the wrong schema or data | Forward | A new migration that corrects it; never edit or delete an applied one | If the previous image can't run on it, fix forward first |
| Data lost or corrupted | Restore, last resort | Roll the image back first if code caused it, then `sudo /opt/nextshop/bin/restore.sh <date>` | auth_db, catalog_db and order_db rewind together: orders, sign-ups and sessions since the dump are gone |
| A wrong or missing secret | Configuration | Fix SSM, run sync-host, recreate the affected services | None |
| A `deploy/` change breaks the host sync | The infra commit | Revert it on nextshop-infra's `main`; sync-host runs on the push. render-env never requires the token, so the token can't be the cause | None |

## Operations

The commands assume a host shell after step 6; before that, add `--profile phase2` after `dc`.

### Logs

```sh
dc logs --tail 200 catalog-service
dc logs -f --since 10m order-service                                      # follow; Ctrl+C to stop
dc logs --since 1h catalog-service order-service | grep '"level":"error"'
dc logs --since 1h catalog-service order-service | grep '<x-request-id>'   # one request across both services
```

- The services log JSON lines (pino) with `service`, `level` and the request's `req.id`. order-service forwards
  `X-Request-Id` to catalog-service, so one id finds both halves of a call.
- The logs never contain query strings, cookies, authorization headers, `x-internal-token` (redacted), the bound
  parameters of a failed query (service-kit's error serializer keeps only `Failed query: <sql>`), or plain emails
  (`maskEmail`; `/track` never logs the submitted email).
- Logs stay on the instance (Docker's `local` driver, 10 MB × 3 per container), as for every app
  ([../runbooks.md](../runbooks.md#inspect-logs)).

### Readiness

`/readyz` isn't reachable through CloudFront; check it on the host.

```sh
dc ps catalog-service order-service                                           # (healthy) or (unhealthy)
docker inspect --format '{{json .State.Health}}' nextshop-catalog-service-1   # the last checks and their output
```

- Unhealthy means the service can't answer `SELECT 1` on its own database within 2 s. Check `dc ps postgres` and the
  service's logs, for example `password authentication failed` after a password rotation: run sync-host, then
  recreate the service.
- Docker doesn't restart an unhealthy container by itself (restart policies act on exits), and Caddy keeps routing to
  it. Fix the cause, and recreate with `dc up -d --no-deps --force-recreate --wait <service>` if needed.
- A healthy `/readyz` with failing pages points elsewhere: auth-service (the services answer 503 `auth_unavailable`)
  or the other service (place-order answers 503 `busy`).

### Rotate the internal API token

1. In CloudShell, run `bash cloudshell-secrets.sh --overwrite` and answer `y` only for `internal-api-token`. Or
   directly (never printed):

   ```sh
   aws ssm put-parameter --name /nextshop/prod/internal-api-token --type SecureString --overwrite \
     --value "$(openssl rand -hex 32)"
   ```

2. Run **sync-host**, or `sudo /opt/nextshop/bin/sync.sh` on the host.
3. Recreate both services in one command, so they disagree for only a few seconds:

   ```sh
   dc up -d --no-deps --force-recreate --wait catalog-service order-service
   ```

4. Check: the token hashes from [step 4](#step-4-deploy-order-service) match, and
   `dc logs --since 10m catalog-service | grep '/internal/' | grep ' 401 '` prints nothing.

A place-order that lands in those few seconds can fail; the shopper's retry carries the same `Idempotency-Key`, so it
resumes or repeats the order safely ([api.md](api.md)).

### Reconciler

order-service runs it at start-up and every 60 s: pending orders older than 5 minutes become `failed` and their stock
is released, and orders with `stock_release_pending` get their release retried ([api.md](api.md)). It needs no care;
check it when stock looks wrong.

```sh
dc exec postgres psql -U postgres -d order_db -c "
  SELECT order_number, status, placed_at, stock_release_pending FROM orders
   WHERE (status = 'pending' AND placed_at < now() - interval '6 minutes') OR stock_release_pending
   ORDER BY placed_at"
dc exec postgres psql -U postgres -d catalog_db -c "
  SELECT r.order_id, r.status, r.created_at, r.released_at, i.product_id, i.qty
    FROM stock_reservations r LEFT JOIN stock_reservation_items i USING (order_id)
   ORDER BY r.created_at DESC LIMIT 20"
```

The first query should return no rows. Rows that stay mean the reconciler can't reach catalog-service: look for
`internal_unauthorized` or connection errors in `dc logs --since 15m order-service`.

### Stock adjustments

- Stock changes only through the admin UI: `/admin/products/<id>` → adjust with a delta and a note, which calls
  `POST /api/catalog/admin/products/:id/stock` (atomic; 409 if the result would go below zero). `PATCH` never touches
  stock.
- Returns never restock automatically. When a returned item is received and can be sold again, add it back with a
  positive delta.
- Never `UPDATE products SET stock = <n>` by hand: it overwrites reservations made in the meantime. If the admin UI is
  down and stock must change, use the same atomic form in catalog_db:

  ```sql
  UPDATE products SET stock = stock + 5, updated_at = now() WHERE id = 17 AND stock + 5 >= 0 RETURNING stock;
  ```

### Demo orders

`POST /api/orders/demo-orders` exists only where `DEMO_ORDERS_ENABLED=true`, which is dev and CI. render-env never
writes it and compose doesn't set it, so production never mounts the route. To confirm:

```sh
dc exec -T order-service printenv DEMO_ORDERS_ENABLED || echo "not set"     # not set
```

Demo history in production comes from real orders that an admin moves along (`processing → in-transit → delivered`),
for example so a tester can try a return.

## Cost impact

The backend adds no AWS resources, so the monthly figures in [../aws-cost.md](../aws-cost.md) barely move.

| Item | Change | About per month |
|---|---|---|
| EC2 | None: the containers fit the t4g.small | $0 |
| ECR | Up to 5 images for each of two more apps | under $0.10 |
| SSM | One more standard SecureString; standard parameters are free | $0 |
| S3 backups | Two small databases more in each nightly dump | cents |
| EBS, CloudFront, data transfer | The same volumes; API requests stay far inside CloudFront's free tier | $0 |
| GitHub Actions minutes (not AWS) | Two more repos deploy on every push (5–10 min each), the services' CI runs a Postgres container, and the cut-over builds four zones at once | $0 while the repos are public ([../runbooks.md](../runbooks.md#github-actions-minutes)) |

**The t4g.medium fallback** is the one real cost: $0.0224 an hour, about $16.35 a month on demand in ap-south-1,
twice the t4g.small. It needs the paid plan, and the t4g.small free trial (until 2026-12-31) doesn't cover it: before
2027 the instance goes from $0 to about $16.35 (paid from credits while they last), and from 2027 it costs about $8.18
more than the t4g.small. Either way the stack comes to about $23 a month before tax, about $27 with 18% GST. That
passes the budget's 80% alert ($20) even before tax, and with GST the $25 `MonthlyBudgetUsd` itself (the budget counts
tax but not credits), so raise the budget in the same stack update or expect the alerts.
