# Local development (Windows)

Everything runs on your PC: the seven apps as Node processes and the gateway plus Postgres in Docker. You browse
**http://localhost:3000**, exactly as production is browsed through its one public origin.

## Prerequisites

| Tool | Version | Notes |
|---|---|---|
| Node.js | 24 (`.nvmrc`) | With npm 11; the root `packageManager` field names 11.13. npm 12 blocks install scripts by default, so stay on 11. |
| Docker Desktop | current | WSL 2 backend. It must be **running** before `npm run dev`. |
| GitHub CLI | current | `gh auth login`. Its token needs `repo` and `read:packages`; check with `gh auth status`. |
| Git | current | Leave `core.autocrlf` as it is; the repos' `.gitattributes` handle line endings (below). |
| VS Code | optional | Open `nextshop.code-workspace` to see all eleven repos at once. |

PowerShell and Git Bash both work. Every helper script is Node (`scripts/*.mjs`), so nothing needs bash.

## First run

```sh
gh repo clone dmitra088/nextshop-infra nextshop
cd nextshop
npm run clone                                  # the ten nested repos, via gh repo clone

export NODE_AUTH_TOKEN=$(gh auth token)        # PowerShell: $env:NODE_AUTH_TOKEN = gh auth token
npm install                                    # all workspaces; npm links the kits from packages/

cp services/auth-service/.env.example services/auth-service/.env
# edit services/auth-service/.env: set BETTER_AUTH_SECRET (below) and, optionally, the Google keys

npm run dev
```

Then open http://localhost:3000.

`NODE_AUTH_TOKEN` is needed whenever npm talks to the registry, because the root `.npmrc` maps `@dmitra088` to GitHub
Packages with `${NODE_AUTH_TOKEN}`. To avoid exporting it in every new shell, set it as a user environment variable
(it's the same `gho_...` token gh already stores), or just re-run the export line.

Generate a Better Auth secret once (32+ random characters) and keep it. Changing it signs everyone out:

```sh
node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"
```

## What `npm run dev` does

1. **`predev`** builds both kits once (`npm run build:kits`) and starts the Docker side (`npm run gateway:up`, which is
   `docker compose -f dev/compose.yml up -d`):
   - `postgres`: postgres:17-alpine on **127.0.0.1:55432**. On the first start of an empty volume,
     `dev/postgres/initdb/01-init.sh` creates `auth_db`, `catalog_db` and `order_db`, each owned by its own role.
   - `gateway`: caddy:2-alpine on **localhost:3000**, routing with `dev/Caddyfile` to `host.docker.internal`. It also
     serves the API docs page itself, from `dev/api-docs` ([API docs](#api-docs)).
2. **`dev`** runs nine processes under `concurrently` (Ctrl+C stops them all):
   - web-kit and service-kit in `tsc --watch`, so kit edits rebuild `dist/` and the apps pick them up;
   - the four zones with `next dev` on 3100–3103;
   - the three services with `tsx watch` on 4000–4002. auth-service runs its database migrations at startup.

The containers keep running after Ctrl+C. Stop them with `npm run gateway:down`. Adding `-v`
(`docker compose -f dev/compose.yml down -v`) also deletes the dev database volume; the next start recreates the
databases empty.

## Ports

| Port | What | Reach it at |
|---|---|---|
| 3000 | Caddy gateway (Docker) | http://localhost:3000. Always browse here. |
| 3100 | storefront `next dev` | health: http://localhost:3100/healthz |
| 3101 | checkout `next dev` | health: http://localhost:3101/checkout-static/healthz |
| 3102 | account `next dev` | health: http://localhost:3102/account-static/healthz |
| 3103 | admin `next dev` | health: http://localhost:3103/admin-static/healthz |
| 4000 | auth-service | health: http://localhost:4000/healthz |
| 4001 | catalog-service | health: http://localhost:4001/healthz |
| 4002 | order-service | health: http://localhost:4002/healthz |
| 55432 | Postgres (Docker) | `127.0.0.1:55432` |

Browsing a zone on its own port shows `Not served by the <zone> zone.` for pages it doesn't own. That's deliberate:
use port 3000.

## API docs

**http://localhost:3000/api/docs** is Swagger UI for the three services. Pick one in the menu at the top right, or
link straight to it:

| Service | Docs | OpenAPI document |
|---|---|---|
| catalog-service | http://localhost:3000/api/docs/?urls.primaryName=catalog-service | `/api/catalog/openapi.json` |
| order-service | http://localhost:3000/api/docs/?urls.primaryName=order-service | `/api/orders/openapi.json` |
| auth-service | http://localhost:3000/api/docs/?urls.primaryName=auth-service | `/api/auth/openapi.json` |

- **Each service serves its own document**, through the gateway like the rest of its API, while its
  `API_DOCS_ENABLED` is on: the default outside production, off in production unless set to `true`. catalog-service
  and order-service serve their committed `openapi.json`, which their tests keep equal to the routes. auth-service
  builds its document from Better Auth at runtime.
- **The page** is `dev/api-docs/`, which the dev gateway serves itself (`@apiDocs` in `dev/Caddyfile`, mounted by
  `dev/compose.yml`). It loads Swagger UI 5.34.1 from jsDelivr, pinned with Subresource Integrity, so it needs the
  internet. Production gateways have no `/api/docs`.
- **Try it out** sends real requests to your local services and databases, from the gateway origin, so writes pass
  the services' same-origin check. Endpoints that need a session use your browser's cookie (the Authorize button
  can't set it). Sign in on the site first, or use Try it out on `POST /sign-in/email` under auth-service: type your
  email and password into the pre-filled body and leave the rest. Its `callbackURL` example, `/`, is a relative path,
  which Better Auth accepts. Admin endpoints need an admin account ([A local admin](#a-local-admin)).
- **Undoing what you tried.** It depends on the database:
  - **order_db:** `npm run db:mock -- --reset` rebuilds the mock orders, carts, wishlists, addresses and returns, and
    the stock they reserve. It also deletes your own account's carts and orders; add `--user you@example.com` to give
    your account its mock data back.
  - **catalog_db:** db:mock doesn't undo admin edits, stock changes or new products. Reset the database
    ([backend README, "Reset one database"](backend/README.md#local-setup-for-backend-work)), then run
    `npm run db:migrate` and `npm run db:mock`.
  - **auth_db:** accounts you signed up there stay.
- **After editing a Caddyfile or `dev/compose.yml`**, `npm run gateway:up` recreates the gateway when the compose file
  changed. For a Caddyfile-only change, run `docker compose -f dev/compose.yml restart gateway`.

To find what holds a port:

```powershell
Get-NetTCPConnection -LocalPort 3000 -State Listen | Select-Object OwningProcess
Get-Process -Id <pid>
```

(or `netstat -ano | findstr :3000` in cmd).

## Windows specifics

### Postgres is on 127.0.0.1:55432, not 5432

Native PostgreSQL 17 and 18 services on this PC already hold 5432 and 5433, so the dev container publishes on
**55432**, bound to 127.0.0.1 only. The local URLs are:

| Service | `DATABASE_URL` |
|---|---|
| auth | `postgres://auth_user:auth_dev_password@127.0.0.1:55432/auth_db` |
| catalog | `postgres://catalog_user:catalog_dev_password@127.0.0.1:55432/catalog_db` |
| order | `postgres://order_user:order_dev_password@127.0.0.1:55432/order_db` |

A psql shell without installing anything:

```sh
docker compose -f dev/compose.yml exec postgres psql -U postgres            # superuser; no password inside the container
docker compose -f dev/compose.yml exec postgres psql -U auth_user auth_db
```

If you point a GUI client at the database, make sure it says port 55432; on 5432 you'd reach the native server. The
dev superuser is `postgres` with password `postgres`.

### Line endings: `core.autocrlf` vs `.gitattributes`

This PC's system git config has `core.autocrlf=true`, which would check text files out with CRLF. CRLF breaks shell
scripts (`$'\r': command not found`, `bad interpreter`) and the Caddyfile inside Linux containers. So every repo's
first commit is a `.gitattributes` with `* text=auto eol=lf`, which overrides autocrlf for that repo. The root
`.editorconfig` also tells editors to write LF.

If a file was committed or checked out before `.gitattributes` existed, renormalise that repo once:

```sh
git add --renormalize . && git commit -m "chore: normalise line endings"
```

PowerShell scripts (`*.ps1`) are the exception and stay CRLF.

### D: is a hard disk

The workspace lives on D:, which is a spinning disk. `next dev` (Turbopack) reads and writes a lot of small files, so
the first compile of each zone takes noticeably longer than on an SSD. That's expected. If it bothers you, move the
whole workspace to the C: SSD (for example `C:\dev\nextshop`); nothing depends on the path.

### Docker Desktop

- It must be running before `npm run dev`, or `gateway:up` fails with "error during connect".
- The gateway reaches your apps through `host.docker.internal`, which Docker Desktop provides (`compose.yml` also maps
  it to `host-gateway`).
- If Windows Firewall asks about Node.js when a dev server starts, allow it on private networks; otherwise the gateway
  container can't reach the zones.
- After editing `dev/Caddyfile`, restart the gateway: `docker compose -f dev/compose.yml restart gateway` (Caddy runs
  with its admin API off).

### `DEV_ZONE_UPSTREAM`

The Next.js dev overlay in every zone requests `/__nextjs*` at the site root, whichever zone rendered the page. The
gateway can only send those requests to one zone, so `dev/compose.yml` picks it with `DEV_ZONE_UPSTREAM` (default
`host.docker.internal:3100`, the storefront). When you're debugging another zone and want its overlay (error details,
stack frames) to work fully, point the variable at it and recreate the gateway:

```sh
DEV_ZONE_UPSTREAM=host.docker.internal:3101 npm run gateway:up        # Git Bash
$env:DEV_ZONE_UPSTREAM = "host.docker.internal:3101"; npm run gateway:up   # PowerShell
```

`docker compose up -d` recreates the container when the value changes. Production has no such route.

## Env files

Each app has a `.env.example` committed and reads a `.env` that is gitignored.

- **auth-service needs one** (`services/auth-service/.env`). It refuses to start without `PUBLIC_URL`
  (`http://localhost:3000`), `BETTER_AUTH_SECRET` (32+ characters) and `DATABASE_URL` (the auth URL above). Add
  `MAIL_OUTBOX_FILE=.mail/outbox.jsonl` to get reset emails in a file. Start from its `.env.example`.
- **The zones** fall back to the local defaults (`PUBLIC_URL=http://localhost:3000`,
  `AUTH_INTERNAL_URL=http://localhost:4000`, `GIT_SHA=dev`), so their `.env` is optional. For catalog-service and
  order-service, copy `.env.example` if they complain about a missing variable.

Every variable, per app and environment, is in [env-matrix.md](env-matrix.md).

## Accounts

### Customers

Register at http://localhost:3000/register, or sign in with Google (below). Sign-up is invite-only:
`CUSTOMER_EMAIL_ALLOWLIST` in `services/auth-service/.env` is a comma-separated, case-insensitive list. Left empty, it
lets everyone in, which is the easy local setting. When set, any other email gets "NextShop is invite-only right now."

### A local admin

```sh
npm run admin:create -- --email admin@example.com --name "Shop Admin"
```

It asks for the password twice without echoing it (at least 12 characters) and creates the user with role `admin`
directly in `auth_db`; there is deliberately no `--password` flag and no HTTP endpoint for this. Then sign in at
http://localhost:3000/admin/login. Use an email that isn't also a customer's Google login: account linking is off, so
one email is either a password account or a Google account.

### Password-reset emails

Locally `MAIL_TRANSPORT=console`: auth-service prints each email to its console, and with
`MAIL_OUTBOX_FILE=.mail/outbox.jsonl` in its `.env` it also appends each one as a JSON line
(`{ at, from, kind, to, subject, text, html, url }`) to **`services/auth-service/.mail/outbox.jsonl`** (gitignored; the
path is relative to `services/auth-service`, where `npm run dev` starts it). auth-service refuses `MAIL_OUTBOX_FILE` in
production. To reset a password, request it at `/forgot-password`, then open the newest link from that file:

```sh
tail -n 1 services/auth-service/.mail/outbox.jsonl                    # Git Bash
Get-Content services/auth-service/.mail/outbox.jsonl -Tail 1          # PowerShell
```

The link looks like `http://localhost:3000/api/auth/reset-password/<token>?callbackURL=%2Freset-password` and lands on
`/reset-password`. The e2e helper `readLatestResetLink()` reads the same file.

### Google sign-in

The Google button says "not configured" until auth-service has credentials. To turn it on:

1. Create the OAuth client ([google-oauth.md](google-oauth.md)) with origin `http://localhost:3000` and redirect URI
   `http://localhost:3000/api/auth/callback/google`.
2. Put `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` in `services/auth-service/.env`.
3. Make sure your Google email is on `CUSTOMER_EMAIL_ALLOWLIST` (or that the list is empty).
4. Restart `npm run dev` so auth-service rereads its env.

## Making a change and shipping it

The workspace root is the nextshop-infra repo, and each folder under `packages/`, `zones/` and `services/`, plus
`mobile/`, is a separate clone of its own repo (the root's `.gitignore` leaves them out). So git does the right thing as long as you run
it in the folder you changed. Opening `nextshop.code-workspace` in VS Code shows all eleven repos in Source Control, each
with its own changes, commit box and push.

A change to one zone, for example checkout:

```sh
cd zones/checkout
git switch main && git pull           # start from the latest main
git switch -c fix/cart-copy           # one branch per change
# ...edit; `npm run dev` at the workspace root shows it in the whole site at http://localhost:3000...
npm run lint                          # also typecheck and test (or from the root: npm run lint -w zones/checkout)
git add -A && git commit -m "Fix cart copy"
git push -u origin fix/cart-copy
gh pr create --fill                   # CI runs on the pull request
gh pr merge --squash --delete-branch  # once CI is green; the push to main deploys checkout (when DEPLOY_ENABLED is on)
```

- Nothing stops a direct push to `main`: no repo has branch protection switched on (GitHub Free offers it in public
  repos). CI runs only on pull requests, though, so use them.
- **A new dependency:** run `npm install <pkg> -w zones/checkout` at the root, then
  `npm run lock-sync -- --only checkout`, and commit `package.json` and `package-lock.json` together. The root lockfile
  isn't committed, so without lock-sync the repo's own lockfile goes stale and CI's `npm ci` fails.
- **A change to a kit and a zone together:** develop both here; the zone uses your local kit straight away. Merge the
  kit change first, release it and bump the consumers ([below](#working-on-the-kits)), then merge the zone change with
  the new pin. Until the kit is published, the zone's CI installs the old version from GitHub Packages and fails.
- A change that spans repos lands as one pull request per repo.

A standalone clone of one repo (say `D:\Github NextJS App\nextshop-checkout`) works for git too, but it runs only that
zone, against the published kit. Keep one working copy per repo, ideally the workspace's, so two clones never drift
apart.

## Working as a team

**Each developer, once:**

1. The owner adds them as a collaborator on all eleven repos (each repo's **Settings → Collaborators**; personal-account
   repos have no teams), and checks that both kit packages let them read: the package settings' **Manage access**
   lists them, or the package inherits access from its repository.
2. `gh auth login`, then `gh auth refresh -s read:packages`: the default login lacks the scope `npm install` needs for
   the kits.
3. Clone nextshop-infra, then `npm run clone`, set `NODE_AUTH_TOKEN`, `npm install`, `npm run dev`
   ([README quick start](../README.md#quick-start-windows-powershell-or-git-bash)).
4. Work from `nextshop.code-workspace` in VS Code, so Source Control shows each repo separately.

**Every day:**

- `npm run pull` brings every repo up to date; it fast-forwards only, and skips any repo with local changes.
- `npm run status` shows each repo's branch, commits to push or pull, and uncommitted changes. Run it before you start
  and before you push; a plain `git status` at the root only ever shows nextshop-infra.
- Give each task one branch per repo it touches, named after the task (`feat/42-gift-wrap`), so its pull requests are
  easy to find. Open each pull request in its own repo, link the task, get a teammate's review, squash-merge.
- Merging to `main` deploys that one app (once deploys are on). Nothing else redeploys.

**Who changes what.** The repos follow the site's areas, so most tasks stay inside one zone or service and four people
rarely collide. To route reviews, add `.github/CODEOWNERS` to a repo and GitHub requests the owner's review
automatically. Nothing *requires* reviews or blocks direct pushes to `main`: no repo has branch protection switched on
(GitHub Free offers it in public repos), so "no direct pushes to main" is a team rule. web-kit and service-kit affect
every app: review their changes carefully, and let one person own kit releases.

**A task that spans repos** (say a new web-kit component used by checkout and account):

1. Use the same branch name in each repo and build them together in the workspace; the zones use your local kit.
2. Merge the kit's pull request first, then release it and bump the consumers
   ([runbooks.md](runbooks.md#release-a-kit-and-roll-it-out)); `bump-kit.mjs` moves every consumer's pin.
3. Then merge the zone pull requests, each including its pin bump.

**When two people change the same repo,** rebase onto the latest `main` before opening or updating your pull request
(`git fetch` then `git rebase origin/main`). If both of you changed dependencies, resolve `package.json`, then rerun
`npm run lock-sync -- --only <repo>` rather than hand-merging `package-lock.json`.

## Working on the kits

- `npm run dev` rebuilds a kit's `dist/` on every save, and the zones or services reload. You don't publish anything
  while developing.
- npm links `packages/web-kit` and `packages/service-kit` into the workspace only while the kit's version satisfies
  each consumer's exact pin. So **don't bump a kit's version by hand**: the version changes only in the release commit
  (`npm version X --workspaces=false`), immediately followed by `node scripts/bump-kit.mjs <kit> X`
  ([runbooks.md](runbooks.md#release-a-kit-and-roll-it-out)).
- Each nested repo commits **its own** `package-lock.json`, resolved against GitHub Packages, because that's what its CI
  installs from. The root lockfile is workspace-only and gitignored. After changing a nested repo's dependencies, run
  `npm run lock-sync -- --only <repo>`.
- Don't run `npm install` inside `packages/`, `zones/` or `services/`; run it at the root (add `-w zones/checkout` to
  target one workspace). `mobile/` isn't a workspace: install it inside its own folder (`npm ci`; see
  [its README](https://github.com/dmitra088/nextshop-mobile#run-it)).

## Checks

```sh
npm run lint                       # every workspace
npm run typecheck
npm run test
npm run build
npm run test -w packages/web-kit   # one workspace
npm run e2e                        # Playwright, with npm run dev up (e2e/README.md)
```

Each repo must also pass these on its own from a clean clone; that's what its CI runs.

## Troubleshooting

| Symptom | Likely cause and fix |
|---|---|
| `npm install` fails with 401 or 403 from `npm.pkg.github.com` | `NODE_AUTH_TOKEN` is unset or lacks `read:packages`. Re-run the export, or `gh auth refresh -s read:packages`. |
| `gateway:up` fails with "error during connect" | Docker Desktop isn't running. |
| `bind: address already in use` on 3000 or 55432 | Another process holds the port; find it with `Get-NetTCPConnection` (above). |
| A page at :3000 is a 502 | That app isn't running yet or crashed; check its prefix in the `npm run dev` output. |
| `Not served by the checkout zone.` | You're on a zone's own port, or the gateway routed a path to the wrong zone. Use :3000; if it happens there, run `node scripts/check-routes.mjs` (after `npm run build:kits`) to compare the Caddyfiles with web-kit's route table. |
| Every page says auth is unavailable (503) | auth-service is down or can't reach Postgres. Check its output; `docker compose -f dev/compose.yml ps`. |
| `password authentication failed for user "auth_user"` | The volume was initialised with different passwords. `docker compose -f dev/compose.yml down -v`, then start again. |
| Script fails in a container with `$'\r': command not found` | CRLF line endings; see "Line endings" above. |
| A kit change doesn't show up | Its `tsc --watch` stopped on a type error (see the `web-kit` / `service-kit` output), or its version no longer matches the consumers' pin (`npm ls @dmitra088/nextshop-web-kit`). |
| `next dev` is slow | First compile on the HDD; later loads are faster. See "D: is a hard disk". |
