# NextShop contracts

The rules every NextShop repo follows. If code and this file disagree, fix one of them in the same change.

## 1. Repos, folders, packages, ports

| Repo | Local folder | Package / app name | Dev port | Container port |
|---|---|---|---|---|
| nextshop-infra | `.` (workspace root) | `nextshop-workspace` | gateway **3000** | Caddy 80 |
| nextshop-web-kit | `packages/web-kit` | `@dmitra088/nextshop-web-kit` | — | — |
| nextshop-service-kit | `packages/service-kit` | `@dmitra088/nextshop-service-kit` | — | — |
| nextshop-storefront | `zones/storefront` | `nextshop-storefront` | 3100 | 3000 |
| nextshop-checkout | `zones/checkout` | `nextshop-checkout` | 3101 | 3000 |
| nextshop-account | `zones/account` | `nextshop-account` | 3102 | 3000 |
| nextshop-admin | `zones/admin` | `nextshop-admin` | 3103 | 3000 |
| nextshop-auth-service | `services/auth-service` | `nextshop-auth-service` | 4000 | 4000 |
| nextshop-catalog-service | `services/catalog-service` | `nextshop-catalog-service` | 4001 | 4000 |
| nextshop-order-service | `services/order-service` | `nextshop-order-service` | 4002 | 4000 |
| nextshop-mobile | `mobile` | `nextshop-mobile` | Metro 8081 | — |

Postgres listens on **`127.0.0.1:55432`** in local dev, because native PostgreSQL services on this PC hold 5432 and 5433.
In production it's `postgres:5432` on the compose network.

## 2. Route ownership

The single source of truth is `ZONES` / `SERVICES` in `@dmitra088/nextshop-web-kit/zones`. The Caddyfiles
(`dev/Caddyfile`, `deploy/Caddyfile`, `deploy/Caddyfile.vps`) must match it; infra CI checks this.

| Owner | Path prefixes | assetPrefix | Health path |
|---|---|---|---|
| storefront (default) | every path nobody else claims | none (`/_next`) | `/healthz` |
| checkout | `/cart`, `/checkout`, `/order` | `/checkout-static` | `/checkout-static/healthz` |
| account | `/account` | `/account-static` | `/account-static/healthz` |
| admin | `/admin` | `/admin-static` | `/admin-static/healthz` |
| auth-service | `/api/auth` | — | `/api/auth/ok` (Better Auth built-in); `/healthz` internally |
| catalog-service | `/api/catalog` | — | `/api/catalog/healthz` |
| order-service | `/api/orders` | — | `/api/orders/healthz` |

- **Dev gateway only:** `/api/docs` and `/api/docs/*` are Swagger UI, which Caddy serves itself from `dev/api-docs`.
  Each service's `GET /api/<svc>/openapi.json` sits inside its own prefix, so it needs no route of its own. The
  production Caddyfiles have neither. `scripts/check-routes.mjs` allows these routes in `dev/Caddyfile` only, and only
  as `file_server`.
- Prefixes match by **path segment**: `/cart` matches `/cart` and `/cart/x`, not `/cartoon`.
- A zone's own `<zone>-static` prefix belongs to that zone.
- **Protected** (need a signed-in user): `/checkout/**`, `/order/**`, `/account/**`, and `/admin/**` except
  `/admin/login`. `/cart` is public.
- Customers sign in at `/login?next=<path>`; admins at `/admin/login?next=<path>`.
- **Login pages never redirect away just because a cookie exists.** Only a validated session does that.
- Health routes return `{"ok":true,"service":"<name>","sha":"<GIT_SHA>"}` with `cache-control: no-store`.
- Crossing zones is a full page load. Use `ZoneLink` / `ZoneNavLink` from web-kit, which render `next/link` for the
  same zone and `<a>` otherwise. Zones' ESLint configs ban importing `next/link` directly.

## 3. Environment variables

All runtime config is server-side env, read at runtime. **Never use `NEXT_PUBLIC_*` for URLs**, so one image works in
every environment. Each app validates its env with zod at startup.

### Zones

| Var | Local | Production |
|---|---|---|
| `PUBLIC_URL` | `http://localhost:3000` | the public origin: `https://dXXXX.cloudfront.net` on AWS, `https://140-245-254-0.sslip.io` on the VM |
| `AUTH_INTERNAL_URL` | `http://localhost:4000` | `http://auth-service:4000` |
| `CATALOG_INTERNAL_URL` | `http://localhost:4001` | `http://catalog-service:4000` |
| `GIT_SHA` | `dev` | build arg → env |

Only the storefront reads `CATALOG_INTERNAL_URL` so far (its catalog pages, through web-kit's `api/catalog`), and in
production it won't start without it. `deploy/bin/render-env.sh` doesn't write it yet: B1b adds it.

### auth-service

| Var | Notes |
|---|---|
| `PORT` | 4000 |
| `PUBLIC_URL` | Gateway origin; becomes Better Auth `baseURL`. Never `:4000`. |
| `BETTER_AUTH_SECRET` | ≥ 32 chars. Generate once; never regenerate on deploy. |
| `DATABASE_URL` | `postgres://auth_user:<pw>@127.0.0.1:55432/auth_db` locally |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Optional. If absent, the Google provider is off and the button shows "not configured". |
| `CUSTOMER_EMAIL_ALLOWLIST` | Comma-separated, case-insensitive. Empty allows everyone locally; required in production (startup fails without it). |
| `MAIL_TRANSPORT` | `console` locally, `ses` in production on AWS (`console` on the VM) |
| `MAIL_FROM` | Verified SES sender in production on AWS (unused with `console`) |
| `AWS_REGION` | For SES |
| `API_DOCS_ENABLED` | `true` or `false`. Serves `GET /api/auth/openapi.json`. Unset or empty: on outside production, off in production. |
| `LOG_LEVEL` | `info` |
| `NODE_ENV` | |
| `GIT_SHA` | |

### catalog-service / order-service

`PORT`, `DATABASE_URL`, `AUTH_INTERNAL_URL`, `PUBLIC_URL`, `LOG_LEVEL`, `GIT_SHA`, and `API_DOCS_ENABLED` (as for
auth-service: it serves `GET /api/catalog/openapi.json` or `GET /api/orders/openapi.json`).

catalog-service also needs `INTERNAL_API_TOKEN`, which order-service will send as `X-Internal-Token` on its
`/internal` calls. A value that is set must be at least 32 characters; production won't start without one, and
elsewhere an unset value falls back to a built-in development token.

**Phase 2 (planned, not binding yet):** the backend adds `ORDER_INTERNAL_URL` (zones), `CATALOG_INTERNAL_URL` for
checkout, account, admin and order-service, `INTERNAL_API_TOKEN` for order-service, and `DEMO_ORDERS_ENABLED`
(order-service, dev and CI only). They become binding here in the change that introduces them; see
[backend/integration.md](backend/integration.md) and [backend/deployment.md](backend/deployment.md).

### Local dev database URLs

The roles are created by `dev/postgres/initdb/01-init.sh`.

| Service | URL |
|---|---|
| auth | `postgres://auth_user:auth_dev_password@127.0.0.1:55432/auth_db` |
| catalog | `postgres://catalog_user:catalog_dev_password@127.0.0.1:55432/catalog_db` |
| order | `postgres://order_user:order_dev_password@127.0.0.1:55432/order_db` |

Each database is **owned** by its role. PostgreSQL 15+ only lets the owner create tables in `public`.

## 4. web-kit public API (`@dmitra088/nextshop-web-kit/...`)

Compiled by `tsc` to `dist/` (ESM, `.js` extensions on relative imports). Client modules start with `"use client"`.
Server-only modules `import "server-only"`.

| Subpath | Exports |
|---|---|
| `theme.css` | Tailwind v4 tokens (`@theme`), `dark` variant on `[data-theme=dark]`, component classes (`.page .btn .btn-primary .btn-secondary .btn-sm .input .field-label .card .stripes .label-mono .pop`) and its own `@source "./dist/**/*.js"`. Zone CSS is just `@import "tailwindcss"; @import "@dmitra088/nextshop-web-kit/theme.css";` |
| `zones` | `Zone`, `Service`, `ZONES`, `SERVICES`, `DEFAULT_ZONE`, `ownerOf(path)`, `zoneOf(path)`, `isSameZone(href, zone)`, `isProtected(path)`, `isAdminPath(path)`, `safeNext(value, fallback)`, `loginHref(next?)`, `adminLoginHref(next?)`, `healthPath(zone)`, `currentZone()` |
| `next-config` | `withZone(zone, config?)`: assetPrefix, `output:'standalone'`, `deploymentId: <zone>-<GIT_SHA>`, `serverActions.allowedOrigins` from `PUBLIC_URL` at build time (production images have none and rely on Next's same-origin check with `X-Forwarded-Host`), small `cacheMaxMemorySize`, `images.unoptimized` for non-default zones, `env.NEXTSHOP_ZONE`, tracing root when the workspace is detected |
| `proxy` | `createZoneProxy(zone)`: health passes; other owners' paths get a 404 `Not served by the <zone> zone.`; protected paths without a session cookie get a 307 to the right login with `?next=` |
| `auth/roles` | `ADMIN_ROLES`, `hasAdminRole(role)` (comma-separated roles) |
| `auth/client` | `authClient` (same-origin `createAuthClient` + `adminClient`), `useSession` |
| `auth/server` | `SessionUser`, `AuthSession`, `getSession()` (React `cache`, forwards cookie + x-forwarded-for, `disableRefresh=true`, 429/5xx/timeouts throw `AuthUnavailableError`), `requireUser(next)`, `requireAdmin(next)`, `authFetch(path, init)` (sets `Origin: PUBLIC_URL`) |
| `commerce/*` | Client-safe domain code ported from the monolith: `catalog`, `taxonomy`, `catalog-query`, `format`, `cart` (pure), `checkout` (pure), `orders` (pure + `SEED_ORDERS`), `wishlist` (constants) |
| `server/*` | Cookie-backed demo state: `cookie-store`, `cart`, `checkout`, `orders`, `wishlist`, `shell` (`getShellData()`) |
| `ui/*` | Ported chrome and components (see `docs/screens.md`) plus `zone-link`, `zone-nav-link`, `toast`, `session-keepalive` |

## 5. Cookie contracts (demo state until Phase 2)

Written only by Server Actions. Attributes: httpOnly, `SameSite=Lax`, `path=/`, 30 days, `Secure` when `NODE_ENV=production`.
Values are JSON; readers re-validate the shape because cookies are client-controlled.

| Cookie | Shape | Cap |
|---|---|---|
| `cart` | `[{ productId, qty (1–10), colour? }]` | 50 lines |
| `wishlist` | `[productId]` | 100 |
| `checkout` | `{ address?: {name,line1,city,postcode,phone}, payment?: {method: card\|upi\|netbanking, last4?} }` | — |
| `orders` | `Order[]`, newest first | 5 (placed orders only) |
| `nextshop-theme` | `light` or `dark` (JS-readable, 1 year) | — |

**Phase 2 (planned):** order-service replaces the `wishlist` and `orders` cookies and the signed-in cart; `cart` stays
for guests (the zone proxy merges it after sign-in) and `checkout` gains a `checkoutId`. See
[backend/integration.md](backend/integration.md).

The Better Auth session cookie (`better-auth.session_token`, `__Secure-` prefixed over https) belongs to auth-service.
Zones only check that it exists (proxy) and forward the whole `Cookie` header to auth-service.

## 6. Auth behaviour

- **Customers**
  - Google: `authClient.signIn.social({ provider: 'google', callbackURL, errorCallbackURL: '/login' })`.
  - Email/password: `signIn.email`, `signUp.email` (name, email, password ≥ 8).
  - Reset: `requestPasswordReset({ email, redirectTo: '/reset-password' })`, then `resetPassword({ newPassword, token })`.
  - All of these run **from the browser**, which sends `Origin`.
  - After success, use `window.location.assign(next)`: a full load, because `next` may be in another zone.
- **Allowlist.** Sign-ups (Google or email) and returning Google sign-ins need an email in
  `CUSTOMER_EMAIL_ALLOWLIST`. The rejection code is `not_invited`, with UI copy "NextShop is invite-only right now."
- **Account linking is off.** A Google sign-in for an email registered with a password fails, and `/login` shows
  "That email uses a password — sign in with email instead."
- **Admins**
  - Created only with `npm run admin:create` (local) or `node dist/scripts/create-admin.js` (prod: Session Manager on
    AWS, SSH on the VM).
  - `/admin/login` signs in with email/password.
  - If the user is not an admin, the page shows "This account doesn't have admin access" with a Sign out button. No
    redirect loop.
- **Server-side guards**
  - `requireUser()` / `requireAdmin()` in **every** protected page, Server Action and Route Handler. Layouts may call
    them for chrome, but a layout is not the guard.
  - The admin check is `hasAdminRole(user.role)`.
- **Sign-out** clears the `checkout` cookie (a Server Action), then calls `authClient.signOut()`, then does a full load
  to `/`.

## 7. Conventions

- Node 24, npm 11, TypeScript 6.0.3 (`strict`). ESM everywhere except the zones' Next defaults and the mobile app's
  Expo defaults.
- Zones use `moduleResolution: bundler`. Services and service-kit use `NodeNext` with `.js` relative imports.
- **Don't add dependencies without updating `package.json`.** In multi-agent runs, list new deps in your report
  instead of running `npm install`.
- `.gitattributes` (`* text=auto eol=lf`) is every repo's first commit.
- Port, don't redesign: keep the monolith's Tailwind classes and copy, then align with
  `design/Ecommerce Prototype v2.dc.html`.
- Typography: use pixel font sizes (`text-[14px]`), not Tailwind's named sizes (`text-sm` …), which carry their own
  line-heights. The design uses the browser's normal line-height (see [screens.md](screens.md#typography-rule)).
- Tests use vitest; nextshop-mobile uses Jest with the `jest-expo` iOS and Android presets. Pure logic gets unit tests
  (zones table, proxy, catalog query, allowlist, role check).
- Every kit, zone and service has `README.md`, `.env.example`, `.gitignore`, `.gitattributes`, `Dockerfile` (zones and
  services), `.dockerignore`, `.github/workflows/ci.yml`, and `deploy.yml` (zones and services) or `release.yml` (kits),
  plus `.github/dependabot.yml`. nextshop-mobile has the same files except `Dockerfile`, `.dockerignore`, `deploy.yml`
  and `release.yml`: it's a native app built with Expo, not a deployed image.

## 8. Docker

- **Zones**
  - Use `# syntax=docker/dockerfile:1`, multi-stage on `node:24-alpine`, platform-neutral (no `--platform` in `FROM`).
    `deploy-app.yml` builds natively for the deploy target: `VPS_PLATFORM` for the VM (**linux/amd64** today, on
    `ubuntu-24.04`), **linux/arm64** for the AWS t4g host or a build-only run (on `ubuntu-24.04-arm`).
  - Install with `RUN --mount=type=secret,id=npm_token,env=NODE_AUTH_TOKEN npm ci`.
  - Build with `ARG GIT_SHA`, then `next build`.
  - The runtime stage copies `.next/standalone`, `.next/static` and `public`, runs as non-root (uid 1001), and sets
    `ENV HOSTNAME=0.0.0.0 PORT=3000`.
  - `HEALTHCHECK` uses Node `fetch` against the zone's health path; the image has no curl.
  - `CMD ["node","server.js"]`.
- **Services**
  - Same base and secret mount: `npm ci`, `tsc`, `npm prune --omit=dev`.
  - Set `ENV PORT=4000`; `HEALTHCHECK` uses Node `fetch` against `/healthz`.
  - `CMD ["node","dist/index.js"]`.

## 9. CI

- **`ci.yml`**
  - Triggers: `pull_request` and `workflow_dispatch`.
  - Permissions: `contents: read`, `packages: read`.
  - Steps: `npm ci` with `NODE_AUTH_TOKEN: ${{ secrets.GITHUB_TOKEN }}`, then lint, typecheck, test, build.
  - `concurrency` with cancel-in-progress, `paths-ignore` for `docs/**` and `**.md`, `timeout-minutes: 15`.
  - nextshop-mobile uses neither kit, so its `ci.yml` has only `contents: read`, no `NODE_AUTH_TOKEN`, and
    `timeout-minutes: 20`. After `npm ci` it runs lint, typecheck, Prettier, Jest, `bundle:check` (an iOS and Android
    `expo export`) and `expo-doctor` instead of a build
    ([its README](https://github.com/dmitra088/nextshop-mobile#ci)).
- **`deploy.yml`** (apps)
  - Triggers: push to `main` and `workflow_dispatch`.
  - The job runs `if: vars.DEPLOY_ENABLED == 'true'` and calls
    `dmitra088/nextshop-infra/.github/workflows/deploy-app.yml@main` with inputs `app` and `health-path`.
  - Permissions: `{contents: read, packages: read, id-token: write}`.
- **`release.yml`** (kits)
  - Triggers on tags `v*` and requires the tag to equal `v` + the package version.
  - Builds, tests, and runs `npm publish` to GitHub Packages with `packages: write`.
- **Dependabot**: monthly, grouped, covering `npm` and `github-actions`. The `better-auth` group includes `auth`. The
  consumers ignore `@dmitra088/*`: Dependabot can't authenticate to GitHub Packages, and kit versions move only with
  `scripts/bump-kit.mjs` ([runbooks.md](runbooks.md#release-a-kit-and-roll-it-out)).
