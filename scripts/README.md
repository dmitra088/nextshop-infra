# scripts

Workspace helpers. They're plain Node ES modules with no dependencies, so they run before `npm install` (except
`mock-data.mjs`, which loads `pg` from services/order-service and needs the workspace install), and the same in
PowerShell, cmd and Git Bash. Child processes are spawned with `shell: false` (npm runs through its `npm-cli.js`,
because Windows won't spawn `npm.cmd` without a shell).

| Script | What it does | Docs |
|---|---|---|
| `clone-all.mjs` (`npm run clone`) | Clones any missing nested repo into `packages/`, `zones/`, `services/` and `mobile/` with `gh repo clone` | [README](../README.md#quick-start-windows-powershell-or-git-bash) |
| `repos.mjs status` / `pull` (`npm run status`, `npm run pull`) | Shows every repo's branch, ahead/behind and uncommitted changes; fast-forwards the clean ones | [local-dev.md](../docs/local-dev.md#working-as-a-team) |
| `bootstrap-github.mjs` | Creates the eleven repos (private), sets nextshop-infra's Actions access to `user` while it's private, prints the manual package-access step | [bootstrap.md](../docs/bootstrap.md) |
| `lock-sync.mjs` (`npm run lock-sync`) | Regenerates each nested repo's own `package-lock.json` against GitHub Packages | [bootstrap.md](../docs/bootstrap.md#6-lock-sync-the-consumers) |
| `bump-kit.mjs <web-kit\|service-kit> <version>` | Pins every consumer to a released kit version, then lock-syncs them | [runbooks.md](../docs/runbooks.md#release-a-kit-and-roll-it-out) |
| `set-repo-vars.mjs` | Sets `DEPLOY_ENABLED` on the deployable repos (`--phase2`, `--disable`) | [deploy.md](../docs/deploy.md#7-turn-on-deploys) |
| `check-routes.mjs` | Checks the three Caddyfiles (dev, AWS, VM) against web-kit's `ZONES` / `SERVICES` (infra CI) | [architecture.md](../docs/architecture.md#gateway-caddy) |
| `mock-data.mjs` (`npm run db:mock`) | Local dev only: fills `order_db` with mock orders, returns, carts, wishlists and addresses, and `catalog_db` with the matching stock reservations plus a draft, an archived and an out-of-stock product (`--reset` wipes and refills, `--user <email>` adds your own account); refuses databases that aren't on this machine | [database.md](../docs/backend/database.md#local-mock-data) |

Every script above except `check-routes.mjs` and `mock-data.mjs` prints each command before running it and accepts:

- `--dry-run`: show what would happen and change nothing. Read-only checks (does a repo exist, is a package published)
  still run when `gh` is available.
- `--help`: usage and options.

`lib/common.mjs` holds the shared pieces: the repo table (`REPOS`, `KITS`), argument parsing, and the `run` / `npm` /
`gh` / `probe` helpers. Add new repos or kits there, not in the individual scripts.

Registry access: scripts that talk to GitHub Packages use `NODE_AUTH_TOKEN`, or the output of `gh auth token` when it's
unset. The token is never printed.
