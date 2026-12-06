# Architecture

NextShop is one website made of seven deployable apps: four Next.js **zones** and three Express **services**. A
gateway puts them all behind one origin and routes each request by its path. The binding details (ports, prefixes, env
vars, cookies) are in [contracts.md](contracts.md); this page explains how the parts fit together and why.

## The picture

> Production below is the AWS design. While the AWS account waits for CloudFront verification, the live site
> (https://140-245-254-0.sslip.io) runs the same Compose stack on one Oracle Cloud VM, where Caddy terminates TLS
> itself: [deploy/vps/README.md](../deploy/vps/README.md) has the differences.

```
                             Production                                         Local dev
Browser ── https://dXXXX.cloudfront.net                       Browser ── http://localhost:3000
   │                                                             │
   ▼                                                             ▼
CloudFront (TLS with the default *.cloudfront.net cert;       Caddy in Docker (dev/compose.yml, port 3000)
  caches only /_next/static/* and /*-static/_next/static/*;      │  same route table (dev/Caddyfile)
  adds the secret X-Origin-Verify header)                        │  → host.docker.internal:3100–3103, 4000–4002
   │ http                                                        ▼
   ▼                                                          apps run on your PC with `npm run dev`
EC2 t4g.small, port 80 open only to CloudFront                Postgres 17 in Docker on 127.0.0.1:55432
   └─ Caddy (deploy/Caddyfile): rejects requests without the header, then routes by path
        /api/auth/*                                      → auth-service     :4000
        /api/catalog/*                                   → catalog-service  :4000   (Phase 2)
        /api/orders/*                                    → order-service    :4000   (Phase 2)
        /cart  /checkout/*  /order/*  /checkout-static/* → checkout zone    :3000
        /account/*  /account-static/*                    → account zone     :3000
        /admin/*  /admin-static/*                        → admin zone       :3000
        everything else                                  → storefront zone  :3000
      postgres:17 (data on its own EBS volume, nightly pg_dump to S3)
```

Everything on the instance runs under Docker Compose, with a memory cap per container (zones 256 MB each,
auth-service 192 MB, Postgres 384 MB, Caddy 64 MB) so the 2 GiB box doesn't swap itself to a halt.

## The apps

### Zones (Next.js 16, App Router)

| Zone | Owns | Asset prefix | Health | What's in it |
|---|---|---|---|---|
| storefront (default) | every path nobody else claims | none (`/_next`) | `/healthz` | Home, catalog, search, product, track order, sign in, register, forgot/reset password, 404 |
| checkout | `/cart`, `/checkout`, `/order` | `/checkout-static` | `/checkout-static/healthz` | Cart, shipping, payment, review, order confirmation |
| account | `/account` | `/account-static` | `/account-static/healthz` | Overview, orders, returns, wishlist, addresses, profile |
| admin | `/admin` | `/admin-static` | `/admin-static/healthz` | Admin sign-in, overview, products, orders, customers |

Each zone is a separate repo, image and container. They share code through **web-kit**
(`@dmitra088/nextshop-web-kit`): the theme, the chrome (header, footer, tab bar, toast…), the mock catalog, the cookie
stores, the route table and the auth helpers. A zone's `next.config.ts` is one line, `withZone("<zone>")`, which sets
the asset prefix, `output: "standalone"`, a per-zone `deploymentId` and, when `PUBLIC_URL` is set at build time, the
Server Actions allowed origin. Production images are built without it, so there Next's same-origin check (the `Origin`
header against `X-Forwarded-Host`, which Caddy sets to the public host) is what admits Server Actions.

### Services (Express 5, TypeScript, ESM)

| Service | Owns | Health | Status |
|---|---|---|---|
| auth-service | `/api/auth` | `/api/auth/ok` (Better Auth), `/healthz` inside the network | Live: Better Auth, `auth_db`, mail, admin CLI |
| catalog-service | `/api/catalog` | `/api/catalog/healthz` | Built: `catalog_db`, public reads, admin products and stock; deploys in Phase 2 |
| order-service | `/api/orders` | `/api/orders/healthz` | Skeleton; deploys in Phase 2 |

They share **service-kit** (`@dmitra088/nextshop-service-kit`): zod env validation, pino logging, error handling,
request validation, the pg pool, `/healthz`, `requireSameOrigin` for writes, and `requireUser` / `requireAdmin` (which
forward the caller's cookie to auth-service). The services accept JSON only and enable no CORS: the browser only ever
reaches them on the same origin.

### Gateway (Caddy)

The route table lives in one place, `ZONES` / `SERVICES` in `@dmitra088/nextshop-web-kit/zones`. Three Caddyfiles
mirror it: `dev/Caddyfile` for local dev, `deploy/Caddyfile` for production on AWS and `deploy/Caddyfile.vps` for the
Oracle VM. Infra CI runs `scripts/check-routes.mjs`, which fails if any of them disagrees with web-kit. Prefixes match
whole path segments: `/cart` and `/cart/x` go to checkout, `/cartoon` goes to the storefront.

On AWS, Caddy also checks the `X-Origin-Verify` header that only CloudFront knows, so nobody can skip CloudFront by
hitting the instance's address directly. The security group already limits port 80 to CloudFront's address ranges;
the header makes sure it's *our* distribution. The Oracle VM has no CloudFront: its Caddy serves ports 80 and 443 and
terminates TLS itself.

### CloudFront

CloudFront terminates TLS on the free `dXXXX.cloudfront.net` name and forwards everything to the instance.

- The default behaviour uses **CachingDisabled** with the **AllViewer** origin request policy and all HTTP methods.
  AllViewer passes the browser's `Host`, cookies and query strings through, which Server Actions and Better Auth need:
  both compare the request's origin with the public URL.
- Only immutable build assets are cached: `/_next/static/*` (storefront) and `/*-static/_next/static/*` (the other
  zones), with **CachingOptimized**. Their file names contain content hashes, so they never go stale.
- Every behaviour adds the managed **SecurityHeadersPolicy**: HSTS (one year), `X-Content-Type-Options: nosniff`,
  `X-Frame-Options: SAMEORIGIN` and `Referrer-Policy: strict-origin-when-cross-origin`.
- The always-free tier (1 TB out, 10 M requests a month) covers this site many times over.

A custom domain later is an ACM certificate in us-east-1 plus an alias on the distribution
([deploy.md](deploy.md#custom-domain-later)).

## Why multi-zones

The brief asked for Next.js microfrontends with a repo per app. Next.js **multi-zones** is the approach the framework
supports for that: each zone is an ordinary Next.js app that owns a set of paths, and a proxy in front stitches them
into one site.

What it buys:

- **Independent repos and deploys.** A checkout change builds and ships only the checkout image. Each repo has its own
  CI, its own Dockerfile and its own health path that reports the deployed git SHA.
- **One origin.** Cookies, including the session, are shared without CORS or token passing, and the browser sees a
  single site.
- **Plain Next.js in every zone.** No runtime module loading. Module Federation doesn't support the App Router, and
  iframes would wreck navigation, SEO and the shared header.
- **Failure isolation.** If the admin zone is down, the shop still sells.

What it costs, and how NextShop handles it:

| Cost | Mitigation |
|---|---|
| Crossing zones is a full page load | Zones are cut along journeys (browse → checkout → account), so users rarely cross mid-task |
| Shared UI must be versioned | web-kit is a package with exact pins; locally npm links it, so edits show up at once ([bootstrap.md](bootstrap.md)) |
| Each zone runs its own Next.js server | Standalone output, small caches, 256 MB caps and `--max-old-space-size=160` keep four zones within 2 GiB |
| `/_next` paths would collide | Every non-default zone has its own `assetPrefix` (`/<zone>-static`) |
| A zone could be browsed on its own port and look like the whole site | Each zone's proxy returns 404 `Not served by the <zone> zone.` for paths it doesn't own |

## Route ownership in each zone

Every zone's `proxy.ts` (Next.js 16's name for middleware; it runs on Node) is `createZoneProxy("<zone>")` from web-kit
plus a literal `config.matcher`. For each request it:

1. lets the zone's own health path through;
2. answers **404 `Not served by the <zone> zone.`** for any path another app owns (`ownerOf(path) !== zone`);
3. sends a request for a **protected path without a session cookie** to sign in with a **307**: `/checkout/**`,
   `/order/**` and `/account/**` go to `/login?next=<path>`, and `/admin/**` (except `/admin/login`) goes to
   `/admin/login?next=<path>`. `/cart` is public.

The proxy only checks that a cookie *exists*. That's an optimisation, not a guard: every protected page, Server Action
and Route Handler calls `requireUser()` or `requireAdmin()`, which validate the session with auth-service. Sign-in pages
never redirect away because a cookie exists, only because a validated session does, so a stale or junk cookie can't
cause a redirect loop.

## Cross-zone navigation

- **Links.** Zones import `ZoneLink` / `ZoneNavLink` from web-kit, never `next/link` (their ESLint configs ban it).
  `ZoneLink` checks `isSameZone(href, currentZone())`: inside the zone it renders `next/link` (client-side
  navigation and prefetch); across zones it renders a plain `<a>`, a full page load that the gateway routes to the
  other zone.
- **Redirects.** After sign-in the browser runs `window.location.assign(next)`, a full load, because `next` may belong
  to another zone. Server redirects use relative `Location` headers so they stay on the public origin.
- **Safety net.** Each zone's `deploymentId` is `<zone>-<sha>`. If a client-side navigation ever reaches a page from
  another zone or another deploy, Next.js notices the mismatch and falls back to a full page load instead of mixing
  bundles.
- **Assets.** Each zone requests its JavaScript and CSS under its own prefix (`/checkout-static/_next/...`), and the
  gateway routes that prefix back to the same zone.

## Session flow

Better Auth runs inside auth-service with `baseURL = PUBLIC_URL`, the gateway origin (`http://localhost:3000` locally;
in production `https://dXXXX.cloudfront.net` on AWS, `https://140-245-254-0.sslip.io` on the VM). The session lives
in the `auth_db` database. The browser holds the
`better-auth.session_token` cookie (`__Secure-better-auth.session_token` over https): httpOnly, `SameSite=Lax`, path
`/`, shared by every zone because they share the origin.

**Signing in with email and password**

1. On `/login` (storefront) the browser calls `authClient.signIn.email()`, a `POST /api/auth/sign-in/email` on the same
   origin. Caddy routes it to auth-service; Better Auth checks the `Origin` header against `PUBLIC_URL`.
2. auth-service verifies the password, creates a session row and sets the cookie.
3. The page runs `window.location.assign(next)`, for example `/checkout/shipping`, which loads in the checkout zone.
4. The checkout proxy sees a cookie and lets the request through. The page calls `requireUser()`, which calls
   `getSession()`. That makes a server-to-server request to `AUTH_INTERNAL_URL/api/auth/get-session?disableRefresh=true`
   with the browser's `Cookie` and `X-Forwarded-For` headers, and caches the answer for the rest of the render.
5. The page renders for that user.

**Keeping the session alive.** Server-side reads pass `disableRefresh=true`, because a refreshed cookie set on a
server-to-server call would never reach the browser. Instead the shared header's `useSession()` (and
`SessionKeepAlive`) call `/api/auth/get-session` from the browser, which lets Better Auth renew the cookie.

**Google.** `authClient.signIn.social({ provider: "google" })` sends the browser to Google, which returns to
`PUBLIC_URL/api/auth/callback/google`. auth-service checks the invite allowlist and that the email isn't already a
password account (account linking is off), then sets the same cookie. See [google-oauth.md](google-oauth.md).

**Invite-only.** Sign-ups (Google or email) and returning Google sign-ins need an email on `CUSTOMER_EMAIL_ALLOWLIST`.
Otherwise the error code is `not_invited` and `/login` says "NextShop is invite-only right now."

**Admins** sign in with email and password at `/admin/login` (admin zone). Admin accounts are created only by the CLI
(`npm run admin:create` locally, `create-admin.js` in the container in production); the HTTP endpoints that could
create users, set roles, change a user's password, delete users or impersonate are disabled. `requireAdmin()` checks `hasAdminRole(user.role)`. A signed-in
customer at `/admin` sees "This account doesn't have admin access" with a Sign out button, never a redirect loop.

**Sign-out** clears the `checkout` cookie (a Server Action), calls `authClient.signOut()`, then loads `/`.

**When auth-service is unavailable** (timeouts, 5xx, 429), `getSession()` throws `AuthUnavailableError` and the page
shows its error boundary (Next answers 500; there's no API to send 503 from a page). It never treats an outage as
"signed out", which would bounce everyone to `/login`. The storefront chrome and sign-in pages render signed out
instead.

**Known limitation (Phase 1).** The admin Overview and Customers pages call Better Auth's `admin/list-users` from the
server. That endpoint refreshes the session in the database (it can't be told `disableRefresh`), but the renewed cookie
can't reach the browser from a server-to-server call, so `SessionKeepAlive` then finds the session already fresh. An
admin who always lands on those pages is asked to sign in again about 7 days after signing in. Fix candidates for
Phase 2: list users from the browser (`authClient.admin.listUsers`), or through a Route Handler that forwards
`Set-Cookie`.

## Data in Phase 1: demo cookies

Phase 1 has no catalog or order database. The catalog (72 products in 12 departments) and two sample orders ship as
code in `web-kit/commerce/*`, identical to the prototype's data. What a shopper does is kept in cookies:

| Cookie | Holds | Cap |
|---|---|---|
| `cart` | `[{ productId, qty (1–10), colour? }]` | 50 lines |
| `wishlist` | `[productId]` | 100 |
| `checkout` | shipping address and payment choice (method and last 4 digits only) | — |
| `orders` | placed orders, newest first | 5 |
| `nextshop-theme` | `light` or `dark` (readable by scripts, 1 year) | — |

- **Only Server Actions write them.** They're httpOnly, `SameSite=Lax`, path `/`, 30 days, `Secure` in production.
- **They're shared across zones** because the zones share the origin: the storefront's "Add to cart" writes `cart`,
  and the checkout zone reads it.
- **Readers re-validate the shape** with zod, because cookies are client-controlled.
- **Placed orders are filtered to the signed-in email.** The two seed orders show as sample history for every
  signed-in user, so returns, tracking and order detail can be demoed.

Prices use 8% tax and free delivery, as in the design. No payment is taken.

## Configuration

Every app reads its configuration from server-side environment variables at runtime and validates them with zod at
startup. Nothing uses `NEXT_PUBLIC_*` for URLs, so the same image runs locally, in CI and in production.
[env-matrix.md](env-matrix.md) lists every variable per app and environment.

## Deploy pipeline

1. A push to `main` in an app repo runs its `deploy.yml`, if the repo variable `DEPLOY_ENABLED` is `true`.
2. That calls the reusable `dmitra088/nextshop-infra/.github/workflows/deploy-app.yml@main`. Its `plan` job picks the
   target from the constants at the top of that file, and the image is built natively for it (the npm token goes in
   as a BuildKit secret) and tagged `sha-<commit>`:
   - **The Oracle VM, today** (`VPS_HOST` set): a `linux/amd64` image (`VPS_PLATFORM`) built on `ubuntu-24.04` and
     streamed over SSH to the VM, whose deploy key can only run `bin/load-image.sh` and `bin/deploy.sh`
     ([deploy/vps/README.md](../deploy/vps/README.md)).
   - **AWS, later** (`VPS_HOST` empty, `DEPLOY_ROLE_ARN` set): an arm64 image built on `ubuntu-24.04-arm` and pushed
     to ECR. The workflow authenticates to AWS through GitHub OIDC (no stored AWS keys) and asks SSM to run the
     `nextshop-deploy` document on the instance, whose `deploy.sh` pulls the image first.
   - With both empty, it only builds the arm64 image: nothing is pushed or deployed.
3. `deploy.sh` updates the tag and runs `docker compose up -d --wait` for that one app. If the container doesn't turn
   healthy, it restores the previous tag (on an app's first deploy there's none, so it removes the container).
4. The workflow fetches the app's health path through the public URL (`VPS_PUBLIC_URL` on the VM, CloudFront on AWS)
   and checks that it reports the new SHA. auth-service's `/api/auth/ok` has no SHA, so for it a 200 is enough.

The VM setup is in [deploy/vps/README.md](../deploy/vps/README.md), the AWS first-time setup in [deploy.md](deploy.md).

## Phase 2

- catalog-service and order-service get real tables (Drizzle) in their own databases, and replace the mock catalog
  and the `cart` / `wishlist` / `orders` cookies.
- The admin zone gets create/update/delete screens.
- Their deploys get switched on in B7, on AWS, one service at a time with
  `node scripts/set-repo-vars.mjs --only <service> --phase2` (`--only` comes with B1b;
  [backend/deployment.md](backend/deployment.md)). `--phase2` alone also turns on auth-service and the four zones.

The approved design (API, databases, frontend switch-over, AWS rollout and the phased execution plan) is in
[backend/README.md](backend/README.md), the entry point for the backend work.
