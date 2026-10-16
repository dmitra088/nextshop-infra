# Environment matrix

Every environment variable, per app and environment. [contracts.md](contracts.md) §3 is the binding list; this page
adds where each value comes from.

All runtime config is **server-side env read at runtime**, validated with zod when the app starts. Nothing uses
`NEXT_PUBLIC_*` for URLs, so one image runs everywhere.

| Environment | Where the values come from |
|---|---|
| **Local** | `npm run dev` on your PC. Each app reads its own `.env` (copied from `.env.example`, gitignored); missing values fall back to the app's local defaults. |
| **CI** | The repo's `ci.yml` (lint, typecheck, test, build). Builds read no runtime config; tests set whatever they need themselves. |
| **Production** | The EC2 host. Fixed values are in `deploy/compose.yml` (`environment:`). Everything else is in `/srv/nextshop/env/<app>.env` (mode 0600), which `deploy/bin/render-env.sh` writes from the SSM parameters under `/nextshop/prod/` (table at the end). |

## Zones (storefront, checkout, account, admin)

| Variable | Local | CI | Production | Notes |
|---|---|---|---|---|
| `PUBLIC_URL` | `http://localhost:3000` (default) | not needed | `https://dXXXX.cloudfront.net` (SSM `public-url`) | The gateway origin. Also the Server Actions allowed origin and the base for absolute links. |
| `AUTH_INTERNAL_URL` | `http://localhost:4000` (default) | not needed | `http://auth-service:4000` (render-env.sh) | Where server code calls `/api/auth/get-session`. |
| `GIT_SHA` | `dev` | not needed | the commit, from the image (`ARG GIT_SHA` → `ENV`) | Reported by the health route; part of `deploymentId`. |
| `NODE_ENV` | `development` (`next dev`) | `production` (`next build`) | `production` (compose) | Cookies are `Secure` in production. |
| `PORT` | 3100 / 3101 / 3102 / 3103 (`next dev -p`) | — | `3000` (Dockerfile, compose) | |
| `HOSTNAME` | — | — | `0.0.0.0` (Dockerfile, compose) | The standalone server must listen on all interfaces. |
| `NODE_OPTIONS` | — | — | `--max-old-space-size=160` (compose) | Keeps the heap inside the 256 MB container cap. |

`NEXTSHOP_ZONE` is not configuration: `withZone()` inlines it at build time.

## auth-service

| Variable | Local (`services/auth-service/.env`) | CI | Production | Notes |
|---|---|---|---|---|
| `PORT` | `4000` | — | `4000` (compose) | |
| `PUBLIC_URL` | `http://localhost:3000` | — | `https://dXXXX.cloudfront.net` (SSM `public-url`) | Better Auth's `baseURL`. Always the gateway origin, never `:4000`. |
| `BETTER_AUTH_SECRET` | 32+ random characters, generated once | set by tests if needed | SSM `better-auth-secret` | Signs session cookies. Never regenerate on deploy; rotation is in [runbooks.md](runbooks.md#rotate-better_auth_secret). |
| `BETTER_AUTH_SECRETS` | unset | — | unset until the first rotation (SSM `better-auth-secrets`, forwarded by render-env.sh) | Versioned secrets, newest first, e.g. `2:<new>,1:<previous>`. Better Auth reads it straight from the environment; `BETTER_AUTH_SECRET` then stays as the legacy key. |
| `DATABASE_URL` | `postgres://auth_user:auth_dev_password@127.0.0.1:55432/auth_db` | — | `postgres://auth_user:<pw>@postgres:5432/auth_db` (password: SSM `auth-db-password`) | auth_db is owned by auth_user. |
| `GOOGLE_CLIENT_ID` | optional | — | SSM `google-client-id` | Set both Google values or neither (auth-service refuses one alone). Both absent: the provider is off and the button says "not configured". |
| `GOOGLE_CLIENT_SECRET` | optional | — | SSM `google-client-secret` | |
| `CUSTOMER_EMAIL_ALLOWLIST` | empty (everyone) or your testers | — | SSM `customer-allowlist` | Comma-separated, case-insensitive. Empty allows everyone locally; auth-service refuses to start in production without it. |
| `MAIL_TRANSPORT` | `console` (default) | — | `ses` (render-env.sh) | `console` logs each email with its link. |
| `MAIL_OUTBOX_FILE` | `.mail/outbox.jsonl` | — | never (refused when `NODE_ENV=production`) | Dev only: the console transport also appends each email as a JSON line there, for you and the e2e helpers. |
| `MAIL_FROM` | optional (default `NextShop <no-reply@nextshop.local>`) | — | SSM `mail-from` | Required with `ses`: the SES-verified sender. |
| `AWS_REGION` | unused | — | the host's region, `ap-south-1` (render-env.sh) | For SES. Credentials come from the instance role; there are no AWS keys anywhere. |
| `LOG_LEVEL` | `info` (`debug` when digging) | — | `info` (compose) | pino level. |
| `NODE_ENV` | `development` | `test` (vitest) | `production` (compose) | |
| `GIT_SHA` | `dev` | — | the commit, from the image | |
| `NODE_OPTIONS` | — | — | `--max-old-space-size=128` (compose) | 192 MB container cap. |

## catalog-service and order-service

Skeletons in Phase 1: they run locally, and their production containers sit behind the compose `phase2` profile until
their deploys are switched on.

| Variable | Local | CI | Production (Phase 2) | Notes |
|---|---|---|---|---|
| `PORT` | `4001` catalog, `4002` order | — | `4000` (compose) | |
| `DATABASE_URL` | `postgres://catalog_user:catalog_dev_password@127.0.0.1:55432/catalog_db` / `postgres://order_user:order_dev_password@127.0.0.1:55432/order_db` | — | `postgres://<role>:<pw>@postgres:5432/<db>` (SSM `catalog-db-password` / `order-db-password`) | Each database is owned by its role. |
| `AUTH_INTERNAL_URL` | `http://localhost:4000` | — | `http://auth-service:4000` | For `requireUser` / `requireAdmin`. |
| `PUBLIC_URL` | `http://localhost:3000` | — | SSM `public-url` | For `requireSameOrigin` on writes. |
| `LOG_LEVEL` | `info` | — | `info` (compose) | |
| `GIT_SHA` | `dev` | — | the commit, from the image | |
| `NODE_ENV` | `development` | `test` | `production` (compose) | |
| `NODE_OPTIONS` | — | — | `--max-old-space-size=96` (compose) | 128 MB container cap. |

## Gateway and database

| Variable | Used by | Local | Production |
|---|---|---|---|
| `DEV_ZONE_UPSTREAM` | dev Caddy (`dev/compose.yml`) | `host.docker.internal:3100` (default); point it at the zone you're debugging ([local-dev.md](local-dev.md#dev_zone_upstream)) | — |
| `ORIGIN_VERIFY` | prod Caddy (`/srv/nextshop/env/caddy.env`) | — | SSM `origin-verify`; CloudFront sends the same value as `X-Origin-Verify`. Caddy refuses to start without it. |
| `POSTGRES_PASSWORD` | Postgres superuser | `postgres` (dev compose) | SSM `postgres-password` (`postgres.env`) |
| `AUTH_DB_PASSWORD`, `CATALOG_DB_PASSWORD`, `ORDER_DB_PASSWORD` | role setup (`deploy/postgres`) | fixed dev passwords in `dev/postgres/initdb/01-init.sh` | SSM `auth-db-password`, `catalog-db-password`, `order-db-password` (`postgres.env`) |

On the host, `/srv/nextshop/images.env` holds `ECR_REGISTRY` and one `<APP>_TAG` per deployed app (for example
`AUTH_SERVICE_TAG=sha-1a2b3c4`). Only `deploy.sh` writes the tags. Every `docker compose` command on the host passes
it with `--env-file`.

## Tooling

| Variable | Used by | Value |
|---|---|---|
| `NODE_AUTH_TOKEN` | npm, through `.npmrc` (`//npm.pkg.github.com/:_authToken=${NODE_AUTH_TOKEN}`) | Local: `gh auth token`. CI: `${{ secrets.GITHUB_TOKEN }}` with `packages: read`. Docker builds: the BuildKit secret `npm_token` (`--mount=type=secret,id=npm_token,env=NODE_AUTH_TOKEN`), never a build arg. |
| `GIT_SHA` (build arg) | Dockerfiles | The commit SHA, passed by `deploy-app.yml`. |
| `E2E_BASE_URL` | Playwright | Default `http://localhost:3000`. |
| `E2E_CUSTOMER_EMAIL`, `E2E_CUSTOMER_PASSWORD`, `E2E_ADMIN_EMAIL`, `E2E_ADMIN_PASSWORD` | `e2e/tests/sessions.spec.ts` | Existing accounts; those tests skip without them. |
| `NEXTSHOP_MAIL_OUTBOX` | e2e helpers | Default `services/auth-service/.mail/outbox.jsonl`. |
| `DEPLOY_ENABLED` (repo variable, not env) | each app's `deploy.yml` | `true` turns on deploys ([deploy.md](deploy.md)); set with `node scripts/set-repo-vars.mjs`. |

## Production SSM parameters (`/nextshop/prod/`)

`render-env.sh` reads everything under the path in one call, decrypting SecureStrings. Values must be one line and
contain no single quote.

| Parameter | Type | Created by | Becomes | Required |
|---|---|---|---|---|
| `better-auth-secret` | SecureString | `aws/cloudshell-secrets.sh` | auth-service `BETTER_AUTH_SECRET` | yes (32+ characters) |
| `better-auth-secrets` | SecureString | you, at the first secret rotation ([runbooks.md](runbooks.md#rotate-better_auth_secret)) | `BETTER_AUTH_SECRETS` | no |
| `postgres-password` | SecureString | `aws/cloudshell-secrets.sh` | Postgres `POSTGRES_PASSWORD` | yes |
| `auth-db-password` | SecureString | `aws/cloudshell-secrets.sh` | `auth_user`'s password, inside auth-service's `DATABASE_URL` | yes |
| `catalog-db-password`, `order-db-password` | SecureString | `aws/cloudshell-secrets.sh` | the Phase 2 roles' passwords | Phase 2 |
| `google-client-id`, `google-client-secret` | SecureString | `aws/cloudshell-secrets.sh` | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | for Google sign-in |
| `customer-allowlist` | SecureString | `aws/cloudshell-secrets.sh` | `CUSTOMER_EMAIL_ALLOWLIST` | required (auth-service won't start without it) |
| `mail-from` | SecureString | `aws/cloudshell-secrets.sh` | `MAIL_FROM` | for reset emails |
| `public-url` | String | the CloudFormation stack (`https://` + the distribution's domain) | every app's `PUBLIC_URL` | yes |
| `origin-verify` | String | the CloudFormation stack (its `OriginVerifySecret` parameter) | Caddy's `ORIGIN_VERIFY` | yes |
| `bucket` | String | the CloudFormation stack | where sync, backups and restores read and write | yes |
| `instance-id` | String | the CloudFormation stack | the host the workflows send Run Command documents to | yes |

Changing a parameter changes nothing by itself: run **sync-host** (or `sudo /opt/nextshop/bin/sync.sh` on the host) to
re-render the env files, then recreate the affected container. [runbooks.md](runbooks.md) has the exact steps.
