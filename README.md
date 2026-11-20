# NextShop

NextShop is a demo shop built as **Next.js 16 multi-zone microfrontends** with **Express 5 + PostgreSQL** services,
all served from one origin. It ports the "Ecommerce Prototype v2" design (22 screens of storefront, checkout and
account, in light and dark) and adds real sign-in with Better Auth: customers use Google or email and password, and
admins sign in at `/admin/login`. It's sized for a handful of users and runs on one small EC2 instance behind
CloudFront, deployed by GitHub Actions.

This repo, **nextshop-infra**, is the workspace root. It holds the local gateway, the AWS stack, the reusable deploy
workflow, the end-to-end tests, the docs and the helper scripts. The other nine repos are cloned inside it.

## Repos

All ten repos are private.

| Repo | Folder | What it is | Dev port |
|---|---|---|---|
| [nextshop-infra](https://github.com/dmitra088/nextshop-infra) | `.` | This repo: gateway (Caddy), dev Postgres, AWS CloudFormation, deploy workflows, e2e, docs, scripts | 3000 |
| [nextshop-web-kit](https://github.com/dmitra088/nextshop-web-kit) | `packages/web-kit` | `@dmitra088/nextshop-web-kit`: theme, shared chrome, mock commerce, cookie stores, zone routing, auth helpers | — |
| [nextshop-service-kit](https://github.com/dmitra088/nextshop-service-kit) | `packages/service-kit` | `@dmitra088/nextshop-service-kit`: env, logging, errors, validation, pg pool, health, auth guards | — |
| [nextshop-storefront](https://github.com/dmitra088/nextshop-storefront) | `zones/storefront` | Default zone: home, catalog, search, product, track order, sign in / register / reset, 404 | 3100 |
| [nextshop-checkout](https://github.com/dmitra088/nextshop-checkout) | `zones/checkout` | `/cart`, `/checkout/*`, `/order/*` | 3101 |
| [nextshop-account](https://github.com/dmitra088/nextshop-account) | `zones/account` | `/account/*` | 3102 |
| [nextshop-admin](https://github.com/dmitra088/nextshop-admin) | `zones/admin` | `/admin/*`: sign-in and a basic dashboard | 3103 |
| [nextshop-auth-service](https://github.com/dmitra088/nextshop-auth-service) | `services/auth-service` | Better Auth on Express: sessions, Google and email sign-in, reset mail, admin CLI | 4000 |
| [nextshop-catalog-service](https://github.com/dmitra088/nextshop-catalog-service) | `services/catalog-service` | Skeleton; replaces the mock catalog in Phase 2 | 4001 |
| [nextshop-order-service](https://github.com/dmitra088/nextshop-order-service) | `services/order-service` | Skeleton; replaces the order cookies in Phase 2 | 4002 |

The two kits are published to GitHub Packages and pinned exactly by their consumers. Inside this workspace npm links
them from `packages/` instead, so kit changes show up in the zones without a release.

## Architecture

```
Browser
  │  https://dXXXX.cloudfront.net          (locally: http://localhost:3000)
  ▼
CloudFront ─ TLS; caches only /_next/static and /<zone>-static/_next/static
  │  http, plus a secret X-Origin-Verify header
  ▼
EC2 t4g.small :80 ─ Caddy gateway: checks the header, routes by path segment
  ├─ /api/auth/*                                   → auth-service      (Better Auth, auth_db)
  ├─ /api/catalog/*  /api/orders/*                 → catalog / order services (Phase 2)
  ├─ /cart  /checkout/*  /order/*  /checkout-static/* → checkout zone
  ├─ /account/*  /account-static/*                 → account zone
  ├─ /admin/*  /admin-static/*                     → admin zone
  └─ everything else                               → storefront zone (default)
     PostgreSQL 17 on its own EBS volume; nightly pg_dump to S3

Locally the same route table runs in Caddy on Docker (:3000) and points at the apps on your PC
(zones 3100–3103, services 4000–4002). Postgres listens on 127.0.0.1:55432.
```

- **One origin, one session cookie.** Every zone sees the Better Auth cookie; no CORS anywhere.
- **Crossing zones is a full page load** (`ZoneLink` renders a plain `<a>`); links inside a zone use `next/link`.
- **Zones never call each other.** Their server code calls auth-service over the internal network.
- **Phase 1 data is demo cookies** (cart, wishlist, checkout progress, placed orders) over a mock catalog.

More in [docs/architecture.md](docs/architecture.md).

## Quick start (Windows; PowerShell or Git Bash)

You need **Node 24** (see `.nvmrc`) with npm 11, **Docker Desktop running**, and the **GitHub CLI logged in**
(`gh auth login`; its token has the `read:packages` scope npm needs).

```sh
# 1. Starting from a fresh clone of nextshop-infra? Clone the other nine repos into it.
gh repo clone dmitra088/nextshop-infra nextshop
cd nextshop
npm run clone

# 2. Install every workspace. npm reads @dmitra088 packages from GitHub Packages with this token.
export NODE_AUTH_TOKEN=$(gh auth token)       # PowerShell: $env:NODE_AUTH_TOKEN = gh auth token
npm install

# 3. One-time: give auth-service its env file, then fill in BETTER_AUTH_SECRET (docs/local-dev.md).
cp services/auth-service/.env.example services/auth-service/.env

# 4. Build the kits, start Caddy + Postgres in Docker, and run the seven apps (plus the kits in watch mode).
npm run dev
```

Open **http://localhost:3000**. The API docs (Swagger UI for auth-service, catalog-service and order-service) are at
**http://localhost:3000/api/docs**. Stop with Ctrl+C, then `npm run gateway:down` to stop the containers.

To sign in as an admin, create one with `npm run admin:create -- --email you@example.com --name "Your Name"` (it asks
for the password). Password-reset emails are printed by auth-service and, with `MAIL_OUTBOX_FILE=.mail/outbox.jsonl` in
its `.env`, saved to `services/auth-service/.mail/outbox.jsonl`. Google sign-in needs a client ID and secret in
`services/auth-service/.env` ([docs/google-oauth.md](docs/google-oauth.md)).

## Everyday commands

| Command | What it does |
|---|---|
| `npm run dev` | Builds the kits, starts the gateway and Postgres (`dev/compose.yml`), runs every app in watch mode |
| `npm run gateway:up` / `gateway:down` | Starts or stops just the Docker side (Caddy on :3000, Postgres on :55432) |
| `npm run lint` / `typecheck` / `test` / `build` | Runs that script in every workspace; add `-w zones/checkout` for one |
| `npm run admin:create -- --email … --name …` | Creates a local admin (prompts for a password of 12+ characters) |
| `npm run e2e` | Playwright contract tests against http://localhost:3000 ([e2e/README.md](e2e/README.md)) |
| `npm run clone` | Clones any missing nested repo (`scripts/clone-all.mjs`) |
| `npm run status` | Every repo's branch, commits to push or pull, and uncommitted changes (each folder is its own git repo; see [local-dev.md](docs/local-dev.md#working-as-a-team)) |
| `npm run pull` | Fast-forwards every repo that has no local changes (`scripts/repos.mjs`) |
| `npm run lock-sync` | Regenerates each nested repo's own lockfile against GitHub Packages (`scripts/lock-sync.mjs`) |
| `node scripts/bump-kit.mjs web-kit 0.2.0` | Pins every consumer to a released kit version, then lock-syncs them |
| `node scripts/bootstrap-github.mjs` | One-time: creates the ten repos and sets Actions access |
| `node scripts/set-repo-vars.mjs` | Turns on `DEPLOY_ENABLED` for the deployable repos |

These scripts print what they do and accept `--dry-run` and `--help`.

## Docs

| Doc | Read it when |
|---|---|
| [docs/contracts.md](docs/contracts.md) | You change routes, ports, env vars, cookies, auth or CI. It's binding for every repo. |
| [docs/architecture.md](docs/architecture.md) | You want the big picture: zones, gateway, CloudFront, sessions, Phase 1 data |
| [docs/local-dev.md](docs/local-dev.md) | You're setting up or debugging the workspace on Windows |
| [docs/env-matrix.md](docs/env-matrix.md) | You need an env var's value for local, CI or production |
| [docs/screens.md](docs/screens.md) | You're working on a screen: route, zone, design lines, monolith source |
| [docs/google-oauth.md](docs/google-oauth.md) | You're creating or changing the Google sign-in client |
| [docs/bootstrap.md](docs/bootstrap.md) | You're creating the GitHub repos and publishing the kits for the first time |
| [docs/deploy.md](docs/deploy.md) | You're standing up AWS or deploying, rolling back, or adding a domain |
| [docs/aws-cost.md](docs/aws-cost.md) | You want to know what AWS costs, or to tear it all down |
| [docs/runbooks.md](docs/runbooks.md) | Something needs doing in production: admins, secrets, backups, logs, memory |
| [docs/backend/README.md](docs/backend/README.md) | You're building the backend (Phase 2): API and DB design, frontend switch-over, AWS rollout, phase plan |

## What's in this repo

| Path | Contents |
|---|---|
| `dev/` | Local gateway: `compose.yml` (Caddy + Postgres), `Caddyfile`, Postgres init scripts, and `api-docs/` (the Swagger UI page at `/api/docs`) |
| `deploy/` | Production compose file, Caddyfile and host scripts (`deploy.sh`, backups, restore) |
| `aws/` | `stack.yaml` (CloudFormation) and the CloudShell secrets script |
| `.github/workflows/` | CI (cfn-lint, Caddyfile validation, routes contract check), the reusable `deploy-app.yml`, stack deploy, host sync, smoke tests |
| `e2e/` | Playwright tests |
| `scripts/` | Cross-platform Node helpers (clone, bootstrap, lock-sync, kit bumps, repo variables, routes check) |
| `design/` | Reference copy of `Ecommerce Prototype v2.dc.html` |
| `docs/` | Everything above |
| `nextshop.code-workspace` | Opens all ten repos in one VS Code window |

The root `.gitignore` excludes `packages/`, `zones/` and `services/` (they're separate repos) and the root
`package-lock.json` (workspace-only install state).
