# NextShop

[![Live demo](https://img.shields.io/website?url=https%3A%2F%2F140-245-254-0.sslip.io&label=live%20demo&up_message=online&down_message=offline)](https://140-245-254-0.sslip.io)
[![CI](https://github.com/dmitra088/nextshop-infra/actions/workflows/ci.yml/badge.svg)](https://github.com/dmitra088/nextshop-infra/actions/workflows/ci.yml)
[![Smoke test](https://github.com/dmitra088/nextshop-infra/actions/workflows/smoke.yml/badge.svg)](https://github.com/dmitra088/nextshop-infra/actions/workflows/smoke.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Next.js 16](https://img.shields.io/badge/Next.js-16-black?logo=nextdotjs)
![Express 5](https://img.shields.io/badge/Express-5-black?logo=express)
![PostgreSQL 17](https://img.shields.io/badge/PostgreSQL-17-4169E1?logo=postgresql&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white)

NextShop is a demo shop built as **Next.js 16 multi-zone microfrontends** with **Express 5 + PostgreSQL** services,
all served from one origin. It ports the "Ecommerce Prototype v2" design (22 screens of storefront, checkout and
account, in light and dark) and adds real sign-in with Better Auth: customers use Google or email and password, and
admins sign in at `/admin/login`. It's sized for a handful of users and built for one small EC2 instance behind
CloudFront, deployed by GitHub Actions. Until that AWS stack is up, the live demo runs on a single Oracle Cloud VM
([deploy/vps/](deploy/vps/README.md)).

This repo, **nextshop-infra**, is the workspace root. It holds the local gateway, the AWS stack, the reusable deploy
workflow, the end-to-end tests, the docs and the helper scripts. The other ten repos are cloned inside it.

**Live demo: [140-245-254-0.sslip.io](https://140-245-254-0.sslip.io)**. It's a demo shop: payments are simulated, and carts and orders are
demo data kept in cookies. Sign-in is real.

| Home, light theme | Home, dark theme |
| --- | --- |
| ![The storefront home page in the light theme](docs/images/home-light.png) | ![The storefront home page in the dark theme](docs/images/home-dark.png) |
| **Product page** | **Cart** |
| ![A product page in the dark theme](docs/images/product-dark.png) | ![The cart with one item in it](docs/images/cart-light.png) |
| **Catalog** | **Admin sign-in** |
| ![The product catalog](docs/images/catalog-light.png) | ![The admin zone's sign-in page](docs/images/admin-login-light.png) |

## Highlights

- **Four Next.js 16 zones, one origin.** Storefront, checkout, account and admin are separate apps in separate repos.
  A Caddy gateway routes by path, so every zone shares one session cookie and nothing needs CORS.
- **Real sign-in.** [Better Auth](https://github.com/dmitra088/nextshop-auth-service) on Express 5 and PostgreSQL: Google or email and
  password for customers, and a separate admin sign-in.
- **Shared kits on GitHub Packages.** [`@dmitra088/nextshop-web-kit`](https://github.com/dmitra088/nextshop-web-kit) (theme, chrome, routing,
  auth helpers) and [`@dmitra088/nextshop-service-kit`](https://github.com/dmitra088/nextshop-service-kit) (env, logging, errors,
  validation, health, auth guards), versioned and pinned exactly by every consumer.
- **Written contracts.** Routes, ports, env vars, cookies and CI rules live in [docs/contracts.md](docs/contracts.md),
  and CI checks the route table against them.
- **CI/CD on GitHub Actions.** Every app, service and kit lints, type-checks, tests (Vitest; Jest in the mobile app) and builds on every pull request;
  this repo's CI runs cfn-lint, actionlint, Caddyfile validation and the route-contract check. One reusable workflow
  builds the image, ships it, health-checks it and rolls back on failure. A daily smoke test checks the live site.
- **Infrastructure as code.** A CloudFormation stack for CloudFront, EC2 (t4g.small), ECR, S3 backups, SES and SSM
  secrets, deployed through GitHub's OIDC provider with no stored AWS keys, plus a low-cost Oracle VM target. Runbooks
  and a cost breakdown are in [docs/](docs).
- **End-to-end tests.** Playwright contract tests run against the gateway ([e2e/](e2e)).
- **A React Native app on the same APIs.** [nextshop-mobile](https://github.com/dmitra088/nextshop-mobile) (Expo SDK 58,
  iOS and Android) signs in with auth-service, reads catalog-service, and keeps its cart and orders on the device.

## Repos

All eleven repos are public.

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
| [nextshop-catalog-service](https://github.com/dmitra088/nextshop-catalog-service) | `services/catalog-service` | Catalog API on `catalog_db`: departments, products, search, and admin products and stock. The storefront's catalog pages and the mobile app read it | 4001 |
| [nextshop-order-service](https://github.com/dmitra088/nextshop-order-service) | `services/order-service` | Skeleton; replaces the order cookies in Phase 2 | 4002 |
| [nextshop-mobile](https://github.com/dmitra088/nextshop-mobile) | `mobile` | React Native app (Expo SDK 58) for iOS and Android: sign-in and catalog on auth-service and catalog-service, the rest on device mock data | 8081 (Metro) |

The two kits are published to GitHub Packages and pinned exactly by their consumers. Inside this workspace npm links
them from `packages/` instead, so kit changes show up in the zones without a release.

## Architecture

The diagram shows the AWS design. The live demo runs the same Compose stack on one Oracle Cloud VM for now, with no
CloudFront: Caddy there terminates TLS itself, and Postgres keeps its data and nightly dumps on the VM's own disk
([deploy/vps/README.md](deploy/vps/README.md)).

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
- **The mobile app** (`mobile/`) calls the same gateway: `/api/auth` with a session cookie it keeps in the device
  keychain and `/api/catalog` for the catalog. Its cart, saved items, checkout and orders are on-device mock data.

More in [docs/architecture.md](docs/architecture.md).

## Quick start (Windows; PowerShell or Git Bash)

You need **Node 24** (see `.nvmrc`) with npm 11, **Docker Desktop running**, and the **GitHub CLI logged in**
(`gh auth login`; its token has the `read:packages` scope npm needs).

```sh
# 1. Starting from a fresh clone of nextshop-infra? Clone the other ten repos into it.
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

The React Native app in `mobile/` isn't an npm workspace: it has its own install and development build, described in
[its README](https://github.com/dmitra088/nextshop-mobile#run-it).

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
| `node scripts/bootstrap-github.mjs` | One-time: creates the eleven repos and sets Actions access |
| `node scripts/set-repo-vars.mjs` | Turns on `DEPLOY_ENABLED` for the deployable repos; read [Pause deploys](docs/runbooks.md#pause-deploys) first |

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
| [docs/deploy.md](docs/deploy.md) | You're standing up AWS, or deploying, rolling back or adding a domain there |
| [deploy/vps/README.md](deploy/vps/README.md) | You're working on the live demo's VM: its setup, deploys, secrets and backups |
| [docs/aws-cost.md](docs/aws-cost.md) | You want to know what AWS costs, or to tear it all down |
| [docs/runbooks.md](docs/runbooks.md) | Something needs doing on the AWS host: admins, secrets, backups, logs, memory |
| [docs/backend/README.md](docs/backend/README.md) | You're building the backend (Phase 2): API and DB design, frontend switch-over, AWS rollout, phase plan |

## What's in this repo

| Path | Contents |
|---|---|
| `dev/` | Local gateway: `compose.yml` (Caddy + Postgres), `Caddyfile`, Postgres init scripts, and `api-docs/` (the Swagger UI page at `/api/docs`) |
| `deploy/` | Production compose file, Caddyfile and host scripts (`deploy.sh`, backups, restore), and `vps/` for the live demo's VM |
| `aws/` | `stack.yaml` (CloudFormation) and the CloudShell secrets script |
| `.github/workflows/` | CI (cfn-lint, Caddyfile validation, routes contract check), the reusable `deploy-app.yml`, stack deploy, host sync, smoke tests |
| `e2e/` | Playwright tests |
| `scripts/` | Cross-platform Node helpers (clone, bootstrap, lock-sync, kit bumps, repo variables, routes check) |
| `design/` | Reference copy of `Ecommerce Prototype v2.dc.html` |
| `docs/` | Everything above |
| `nextshop.code-workspace` | Opens all eleven repos in one VS Code window |

The root `.gitignore` excludes `packages/`, `zones/`, `services/` and `mobile/` (they're separate repos) and the root
`package-lock.json` (workspace-only install state).

## License

[MIT](LICENSE) © 2026 Debjoy Mitra
