# NextShop e2e

Playwright tests that check the running system against [`docs/contracts.md`](../docs/contracts.md). They start
nothing themselves: bring the stack up with `npm run dev` first, then run them from the workspace root.

```sh
npx playwright install chromium     # once per machine
npm run e2e                         # every test, both projects
npm run e2e -- --project=desktop    # one project
npm run e2e -- tests/routing.spec.ts
npx playwright test --list -c e2e/playwright.config.ts   # list without running
```

## Projects

| Project | Viewport | Notes |
|---|---|---|
| `desktop` | 1440 × 900 | Chromium. Runs everything, including the `@http` request-only tests. |
| `mobile` | 375 × 812 | Chromium with Pixel 7 touch/mobile emulation. Skips `@http` tests (they'd only repeat). |

The `list` reporter prints results. Failures keep a screenshot and a trace in `e2e/test-results/` (gitignored); open a
trace with `npx playwright show-trace e2e/test-results/<test>/trace.zip`. The first run after `npm run dev` starts is
slower, because `next dev` compiles each route on its first request (hence the 60 s test timeout).

## Tests

| File | What it checks | Needs |
|---|---|---|
| `tests/routing.spec.ts` | Health paths (through the gateway and on each zone's port), 404 `Not served by the <zone> zone.` for other apps' paths, segment-aware prefixes, 307 to `/login?next=` or `/admin/login?next=`, public paths, sign-in pages ignoring a bare cookie | The stack |
| `tests/guards.spec.ts` | A junk session cookie ends on the sign-in page without a redirect loop | The stack |
| `tests/sessions.spec.ts` | Signed-in customer and admin access, customer refused at `/admin`, sign-out | The accounts below; skipped otherwise |
| `tests/catalog.spec.ts` | The catalog pages show what `GET /api/catalog/*` answers in the test: `/products` and a department listing (total and first page), the home page's rails, a search and its "Refine within" departments, a product's name and price, 404 for an unknown or malformed id. Product states found with one read-only catalog_db query: "Only N left" at stock 1 to 5, "Out of stock" with Add to cart disabled at 0, "No longer available" and no Add to cart when archived, 404 for a draft. Writes nothing | The stack (local only until catalog-service is deployed); `npm run db:mock` for the stock 0, archived and draft products, each skipped without one |
| `tests/api-docs.spec.ts` | Each service's `GET /api/<svc>/openapi.json` through the gateway (OpenAPI 3.1, `private, no-store`, a known path; auth-service's with the relative server `/api/auth` and no bearer auth), the 308 from `/api/docs` to `/api/docs/` keeping a `?urls.primaryName=` query, Subresource Integrity on the three CDN assets, the three definitions in Swagger UI's menu, Try it out on `GET /api/catalog/departments` answering 200, and Try it out on `POST /sign-in/email` signing in with the pre-filled body once an email and password are typed in. The sign-in writes a session row and signs out again; nothing else writes | The stack (local only: production has no API docs); the internet, for Swagger UI from jsDelivr; the customer account below for the sign-in, skipped without it |
| `tests/screenshots.spec.ts` | Captures every route in light and dark at both widths into `e2e/screenshots/<project>/<theme>/` for comparison with the design ([docs/screens.md](../docs/screens.md)). Asserts nothing about the UI; fails only on 5xx. | `E2E_SCREENSHOTS=1`; signed-in groups need the accounts below |

`tests/contract.ts` copies the parts of the contract the tests use (ports, health paths, protected and public paths).
It is deliberately not imported from web-kit, so drift between web-kit, the Caddyfiles and the contract fails here.

## Environment

| Variable | Default | Use |
|---|---|---|
| `E2E_BASE_URL` | `http://localhost:3000` | Where the gateway is. Pointing it anywhere but localhost (the live site, say) skips the zone-port checks, the catalog-service and order-service health checks, and all of `catalog.spec.ts` and `api-docs.spec.ts`. |
| `E2E_CUSTOMER_EMAIL`, `E2E_CUSTOMER_PASSWORD` | unset | An allowlisted customer with a password, for `sessions.spec.ts`. |
| `E2E_ADMIN_EMAIL`, `E2E_ADMIN_PASSWORD` | unset | An admin from `npm run admin:create`, for `sessions.spec.ts`. Scripted: `printf '%s\n' "$E2E_ADMIN_PASSWORD" \| npm run admin:create -- --email "$E2E_ADMIN_EMAIL" --name "E2E Admin" --password-stdin` |
| `NEXTSHOP_MAIL_OUTBOX` | `services/auth-service/.mail/outbox.jsonl` | Where `readLatestResetLink()` reads mail. |
| `CATALOG_DATABASE_URL` | `postgres://catalog_user:catalog_dev_password@127.0.0.1:55432/catalog_db` | Where `catalog.spec.ts` looks up its product states, read-only; the same variable `npm run db:mock` uses. |
| `E2E_SCREENSHOTS` | unset | `1` turns on `screenshots.spec.ts`: `E2E_SCREENSHOTS=1 npm run e2e -- tests/screenshots.spec.ts`. |

## Against production

```sh
# The live demo on the Oracle VM; on AWS, use the CloudFront URL (https://dXXXX.cloudfront.net) instead.
E2E_BASE_URL=https://140-245-254-0.sslip.io npm run e2e -- --project=desktop          # Git Bash
$env:E2E_BASE_URL='https://140-245-254-0.sslip.io'; npm run e2e -- --project=desktop  # PowerShell
```

With no `E2E_*` accounts and `E2E_SCREENSHOTS` unset, only `routing.spec.ts` and `guards.spec.ts` run: page loads and
GETs, with no sign-ups and no writes. Leave the account variables unset for production: `sessions.spec.ts` signs in
repeatedly, which trips Better Auth's sign-in rate limit (3 per 10 seconds per address), and it writes session rows.

## Helpers (`tests/helpers.ts`)

- `setTheme(page, "dark" | "light", { reload? })` sets the `nextshop-theme` cookie (call it before `page.goto`).
- `readLatestResetLink({ email?, after?, timeoutMs? })` waits for the newest password-reset link in the local mail
  outbox (auth-service with `MAIL_TRANSPORT=console` and `MAIL_OUTBOX_FILE=.mail/outbox.jsonl`). Take `outboxSize()`
  before triggering a reset and pass it as `after`. `resetTokenFromLink(link)` pulls the token out of either link
  form.
- `seedCheckoutCookies(page)` writes the `cart` and `checkout` cookies in their contract shapes (product 1 in the cart,
  the design's demo address, a card ending 4242), so a test can open any checkout step directly.
- `zoneOrigin(zone)`, `isLocalRun()`, `workspaceRoot()`, `readOutbox()`.

UI flows (register, reset, checkout) belong in new spec files once the screens settle; keep contract checks in the
files above.
