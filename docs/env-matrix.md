# Environment matrix

Every environment variable, per app and environment. [contracts.md](contracts.md) §3 is the binding list; this page
adds where each value comes from.

All runtime config is **server-side env read at runtime**, validated with zod when the app starts. Nothing uses
`NEXT_PUBLIC_*` for URLs, so one image runs everywhere.

| Environment | Where the values come from |
|---|---|
| **Local** | `npm run dev` on your PC. Each app reads its own `.env` (copied from `.env.example`, gitignored); missing values fall back to the app's local defaults. |
| **CI** | The repo's `ci.yml` (lint, typecheck, test, build). Builds read no runtime config; tests set whatever they need themselves. |
| **Production** | The EC2 host on AWS. Fixed values are in `deploy/compose.yml` (`environment:`). Everything else is in `/srv/nextshop/env/<app>.env` (mode 0600), which `deploy/bin/render-env.sh` writes from the SSM parameters under `/nextshop/prod/` (table at the end). The live demo's Oracle VM uses the same files, but render-env.sh fills them from `/etc/nextshop/secrets.env` instead of SSM ([deploy/vps/README.md](../deploy/vps/README.md)). |

## Zones (storefront, checkout, account, admin)

| Variable | Local | CI | Production | Notes |
|---|---|---|---|---|
| `PUBLIC_URL` | `http://localhost:3000` (default) | not needed | the public origin, from `public-url`: `https://dXXXX.cloudfront.net` on AWS, `https://140-245-254-0.sslip.io` on the VM | The gateway origin. web-kit sends it as the `Origin` of its server-side calls to auth-service, and Better Auth checks it on writes. Not the Server Actions origin in production (below the table). |
| `AUTH_INTERNAL_URL` | `http://localhost:4000` (default) | not needed | `http://auth-service:4000` (render-env.sh) | Where server code calls `/api/auth/get-session`. |
| `CATALOG_INTERNAL_URL` | `http://localhost:4001` (default) | not needed | `http://catalog-service:4000`, required. Nothing writes it yet: render-env.sh gains it in B1b | Storefront only so far (checkout, account and admin don't read it yet): where its catalog pages call catalog-service, through web-kit's catalog client. Production has no fallback, so without it the storefront fails its health check. |
| `GIT_SHA` | `dev` | not needed | the commit, from the image (`ARG GIT_SHA` → `ENV`) | Reported by the health route; part of `deploymentId`. |
| `NODE_ENV` | `development` (`next dev`) | `production` (`next build`) | `production` (compose) | Cookies are `Secure` in production. |
| `PORT` | 3100 / 3101 / 3102 / 3103 (`next dev -p`) | — | `3000` (Dockerfile, compose) | |
| `HOSTNAME` | — | — | `0.0.0.0` (Dockerfile, compose) | The standalone server must listen on all interfaces. |
| `NODE_OPTIONS` | — | — | `--max-old-space-size=160` (compose) | Keeps the heap inside the 256 MB container cap. |
| `KEEP_ALIVE_TIMEOUT` | — | — | `130000` (compose) | Milliseconds the standalone server keeps an idle connection open; Next's default is 5 s. Caddy reuses upstream connections for up to 2 minutes, so a form POST sent on a connection the zone had just closed would get a 502. 130 s outlasts Caddy. auth-service and the Phase 2 services set the same in code. |

`NEXTSHOP_ZONE` is not configuration: `withZone()` inlines it at build time.

**Server Actions origin.** `withZone()` adds `PUBLIC_URL`'s host to `serverActions.allowedOrigins`, but it reads
`PUBLIC_URL` when `next build` evaluates the config, and the standalone server keeps that build-time config. The images
`deploy-app.yml` builds get no `PUBLIC_URL` (`GIT_SHA` is the only build arg, and `.dockerignore` keeps `.env` files
out), so production has no allowlist, and the runtime `PUBLIC_URL` doesn't add one. Server Actions pass Next's
same-origin check instead: the `Origin` header's host must equal the first `X-Forwarded-Host` (or `Host`, without one).
Caddy sets `X-Forwarded-Host` to the request's `Host`, which is the public host because CloudFront's Managed-AllViewer
origin request policy forwards the viewer's `Host`. An origin request policy that drops `Host`, or a proxy that rewrites
it, fails every Server Action with "Invalid Server Actions request". Locally it differs: Next loads the zone's `.env`
files before it evaluates the config, so a local build with `PUBLIC_URL` in one of them does get the allowlist.

## auth-service

| Variable | Local (`services/auth-service/.env`) | CI | Production | Notes |
|---|---|---|---|---|
| `PORT` | `4000` | — | `4000` (compose) | |
| `PUBLIC_URL` | `http://localhost:3000` | — | the public origin, from `public-url` (as for the zones) | Better Auth's `baseURL`. Always the gateway origin, never `:4000`. |
| `BETTER_AUTH_SECRET` | 32+ random characters, generated once | set by tests if needed | SSM `better-auth-secret` | Signs session cookies. Never regenerate on deploy; rotation is in [runbooks.md](runbooks.md#rotate-better_auth_secret). |
| `BETTER_AUTH_SECRETS` | unset | — | unset until the first rotation (SSM `better-auth-secrets`, forwarded by render-env.sh) | Versioned secrets, newest first, e.g. `2:<new>,1:<previous>`. Better Auth reads it straight from the environment; `BETTER_AUTH_SECRET` then stays as the legacy key. |
| `DATABASE_URL` | `postgres://auth_user:auth_dev_password@127.0.0.1:55432/auth_db` | — | `postgres://auth_user:<pw>@postgres:5432/auth_db` (password: SSM `auth-db-password`) | auth_db is owned by auth_user. |
| `GOOGLE_CLIENT_ID` | optional | — | SSM `google-client-id` | Set both Google values or neither. With only one, render-env.sh stops the sync (auth-service would refuse to start). Both absent: the provider is off and the button says "not configured". |
| `GOOGLE_CLIENT_SECRET` | optional | — | SSM `google-client-secret` | |
| `CUSTOMER_EMAIL_ALLOWLIST` | empty (everyone) or your testers | — | SSM `customer-allowlist` | Comma-separated, case-insensitive. Empty allows everyone locally; auth-service refuses to start in production without it. |
| `MAIL_TRANSPORT` | `console` (default) | — | `ses` (render-env.sh); `console` on the VM | `console` logs each email with its link. |
| `MAIL_OUTBOX_FILE` | `.mail/outbox.jsonl` | — | never (refused when `NODE_ENV=production`) | Dev only: the console transport also appends each email as a JSON line there, for you and the e2e helpers. |
| `MAIL_FROM` | optional (default `NextShop <no-reply@nextshop.local>`) | — | `NextShop <address>` (SSM `mail-from`, which the stack builds from `MailFromAddress`); on the VM, `mail-from` from `secrets.env` if set (unused with `console`) | Required with `ses` (auth-service won't start without it), so render-env.sh stops the sync without it. The address is the stack's `MailFromAddress` (lowercase): the same value as the SES identity and the instance role's send permission, so the three always match. |
| `AWS_REGION` | unused | — | the host's region, `ap-south-1` (render-env.sh); not set on the VM | For SES. Credentials come from the instance role, and only auth-service can reach the instance metadata service for them: it has the fixed address `172.30.0.10`, and `bin/imds-guard.sh` blocks every other container. There are no AWS keys anywhere. |
| `API_DOCS_ENABLED` | unset (on) | unset (on) | unset (off) | `true` or `false`. Serves `GET /api/auth/openapi.json` for the dev Swagger UI ([local-dev.md](local-dev.md#api-docs)). Unset or empty: on unless `NODE_ENV=production`. |
| `LOG_LEVEL` | `info` (`debug` when digging) | — | `info` (compose) | pino level. |
| `NODE_ENV` | `development` | `test` (vitest) | `production` (compose) | |
| `GIT_SHA` | `dev` | — | the commit, from the image | |
| `NODE_OPTIONS` | — | — | `--max-old-space-size=128` (compose) | 192 MB container cap. |

## catalog-service and order-service

Neither is deployed yet: they run locally, and their production containers sit behind the compose `phase2` profile
until their deploys are switched on.

| Variable | Local | CI | Production (Phase 2) | Notes |
|---|---|---|---|---|
| `PORT` | `4001` catalog, `4002` order | — | `4000` (compose) | |
| `DATABASE_URL` | `postgres://catalog_user:catalog_dev_password@127.0.0.1:55432/catalog_db` / `postgres://order_user:order_dev_password@127.0.0.1:55432/order_db` | — | `postgres://<role>:<pw>@postgres:5432/<db>` (SSM `catalog-db-password` / `order-db-password`) | Each database is owned by its role. |
| `AUTH_INTERNAL_URL` | `http://localhost:4000` | — | `http://auth-service:4000` | For `requireUser` / `requireAdmin`. |
| `PUBLIC_URL` | `http://localhost:3000` | — | SSM `public-url` | For `requireSameOrigin` on writes. |
| `INTERNAL_API_TOKEN` | unset (a built-in development token) | — | required, 32+ characters: SSM `internal-api-token` (SecureString). Not created or written yet: `aws/cloudshell-secrets.sh` and render-env.sh gain it in B1b | catalog-service only so far (order-service's `main` doesn't read it yet). What order-service will send as `X-Internal-Token` on `/internal/*`. A value you set must be 32+ characters in every environment, or the service won't start. |
| `API_DOCS_ENABLED` | unset (on) | unset (on) | unset (off) | `true` or `false`. Serves `GET /api/catalog/openapi.json` or `/api/orders/openapi.json`, the committed file, for the dev Swagger UI. Unset or empty: on unless `NODE_ENV=production`. |
| `LOG_LEVEL` | `info` | — | `info` (compose) | |
| `GIT_SHA` | `dev` | — | the commit, from the image | |
| `NODE_ENV` | `development` | `test` | `production` (compose) | |
| `NODE_OPTIONS` | — | — | `--max-old-space-size=96` (compose) | 128 MB container cap. |

## Gateway and database

| Variable | Used by | Local | Production |
|---|---|---|---|
| `DEV_ZONE_UPSTREAM` | dev Caddy (`dev/compose.yml`) | `host.docker.internal:3100` (default); point it at the zone you're debugging ([local-dev.md](local-dev.md#dev_zone_upstream)) | — |
| `ORIGIN_VERIFY` | AWS Caddy (`/srv/nextshop/env/caddy.env`) | — | SSM `origin-verify`; CloudFront sends the same value as `X-Origin-Verify`. Caddy refuses to start without it. |
| `SITE_ADDRESS` | VM Caddy (`/srv/nextshop/env/caddy.env`, `deploy/Caddyfile.vps`) | — | The host name in `public-url` (`140-245-254-0.sslip.io` on the Oracle VM), written by render-env.sh; Caddy gets its TLS certificate for it. |
| `POSTGRES_PASSWORD` | Postgres superuser | `postgres` (dev compose) | SSM `postgres-password` (`postgres.env`) |
| `AUTH_DB_PASSWORD`, `CATALOG_DB_PASSWORD`, `ORDER_DB_PASSWORD` | role setup (`deploy/postgres`) | fixed dev passwords in `dev/postgres/initdb/01-init.sh` | SSM `auth-db-password`, `catalog-db-password`, `order-db-password` (`postgres.env`) |

On the host, `/srv/nextshop/images.env` holds `ECR_REGISTRY` and one `<APP>_TAG` per deployed app (for example
`AUTH_SERVICE_TAG=sha-<full 40-character commit SHA>`; `deploy-app.yml` tags every image with the full SHA, never a
short one). Only `deploy.sh` writes the tags. Every `docker compose` command on the host passes it with `--env-file`.

## Tooling

| Variable | Used by | Value |
|---|---|---|
| `NODE_AUTH_TOKEN` | npm, through `.npmrc` (`//npm.pkg.github.com/:_authToken=${NODE_AUTH_TOKEN}`) | Local: `gh auth token`. CI: `${{ secrets.GITHUB_TOKEN }}` with `packages: read`. Docker builds: the BuildKit secret `npm_token` (`--mount=type=secret,id=npm_token,env=NODE_AUTH_TOKEN`), never a build arg. |
| `GIT_SHA` (build arg) | Dockerfiles | The commit SHA, passed by `deploy-app.yml`. It's the only build arg. |
| `E2E_BASE_URL` | Playwright | Default `http://localhost:3000`. |
| `E2E_CUSTOMER_EMAIL`, `E2E_CUSTOMER_PASSWORD`, `E2E_ADMIN_EMAIL`, `E2E_ADMIN_PASSWORD` | `e2e/tests/sessions.spec.ts` | Existing accounts; those tests skip without them. |
| `NEXTSHOP_MAIL_OUTBOX` | e2e helpers | Default `services/auth-service/.mail/outbox.jsonl`. |
| `DEPLOY_ENABLED` (repo variable, not env) | each app's `deploy.yml` | `true` turns on deploys ([deploy.md](deploy.md)); set with `node scripts/set-repo-vars.mjs`. |

## Production SSM parameters (`/nextshop/prod/`)

`render-env.sh` reads everything under the path in one call, decrypting SecureStrings. Values must be one line and
contain no single quote. It stops the sync, before Postgres or Caddy start, when a required parameter is missing, when
`better-auth-secret` is shorter than 32 characters, or when only one of the two Google values is set.

| Parameter | Type | Created by | Becomes | Required |
|---|---|---|---|---|
| `better-auth-secret` | SecureString | `aws/cloudshell-secrets.sh` | auth-service `BETTER_AUTH_SECRET` | yes (32+ characters) |
| `better-auth-secrets` | SecureString | you, at the first secret rotation ([runbooks.md](runbooks.md#rotate-better_auth_secret)) | `BETTER_AUTH_SECRETS` | no |
| `postgres-password` | SecureString | `aws/cloudshell-secrets.sh` | Postgres `POSTGRES_PASSWORD` | yes |
| `auth-db-password` | SecureString | `aws/cloudshell-secrets.sh` | `auth_user`'s password, inside auth-service's `DATABASE_URL` | yes |
| `catalog-db-password`, `order-db-password` | SecureString | `aws/cloudshell-secrets.sh` | the Phase 2 roles' passwords | Phase 2 |
| `google-client-id`, `google-client-secret` | SecureString | `aws/cloudshell-secrets.sh` (a blank client ID skips both; once there is one, the secret is required) | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | for Google sign-in: both or neither |
| `customer-allowlist` | SecureString | `aws/cloudshell-secrets.sh` | `CUSTOMER_EMAIL_ALLOWLIST` | yes (auth-service won't start without it) |
| `public-url` | String | the CloudFormation stack (`https://` + the distribution's domain) | every app's `PUBLIC_URL` | yes |
| `origin-verify` | String | the CloudFormation stack (its `OriginVerifySecret` parameter) | Caddy's `ORIGIN_VERIFY` | yes |
| `mail-from` | String | the CloudFormation stack (`NextShop <` + its `MailFromAddress` parameter + `>`) | `MAIL_FROM` | yes |
| `bucket` | String | the CloudFormation stack | where sync, backups and restores read and write | yes |
| `instance-id` | String | the CloudFormation stack | the host the workflows send Run Command documents to | yes |

Changing a parameter changes nothing by itself: run **sync-host** (or `sudo /opt/nextshop/bin/sync.sh` on the host) to
re-render the env files, then recreate the affected container. [runbooks.md](runbooks.md) has the exact steps.

Change the stack's String parameters through the stack, never by hand in SSM. A hand edit would be overwritten at the
stack's next update of that parameter, and a `mail-from` that no longer matches `MailFromAddress` can't send: the
instance role may send only from `MailFromAddress`.
