# GitHub bootstrap (one time)

This takes the eleven local repos to GitHub with green CI. The order matters: the eight consumer repos install the kits
from GitHub Packages, so the kits must be **published** and the consumers **granted access** before the consumers' CI
can pass.

```
1. create the 11 repos (script)        5. MANUAL: package access (both packages)
2. push nextshop-infra                 6. lock-sync the consumers
3. push the two kits                   7. push the consumers, run CI
4. tag v0.1.0 → release.yml publishes  8. private infra only: Actions access is "user"
```

## 0. Before you start

- Phase 1 is done locally: `npm run lint`, `typecheck`, `test` and `build` pass at the root.
- `gh auth status` shows you logged in as **dmitra088** with the scopes `repo`, `workflow` (needed to push files under
  `.github/workflows/`) and `read:packages`. Add a missing one with `gh auth refresh -s workflow,read:packages`.
- In a shell for the commands below: `export NODE_AUTH_TOKEN=$(gh auth token)` (PowerShell:
  `$env:NODE_AUTH_TOKEN = gh auth token`).

## 1. Create the repos

```sh
node scripts/bootstrap-github.mjs --dry-run    # shows what exists and what it would do
node scripts/bootstrap-github.mjs
```

The script:

- creates any of the eleven repos that don't exist, **private**, with the description from that repo's `package.json`
  (`nextshop-infra` uses the root `package.json`). Make each one public when it's ready: all of NextShop's repos are;
- while `nextshop-infra` is private, sets its **Actions access** to `user`, so the other private repos owned by
  dmitra088 may call its reusable `deploy-app.yml`:
  `gh api -X PUT repos/dmitra088/nextshop-infra/actions/permissions/access -f access_level=user`.
  A public `nextshop-infra` needs nothing: any repo may call a public repo's reusable workflows, and GitHub refuses
  the setting there (HTTP 422, "Access policy only applies to internal and private repositories");
- prints the manual package-access step (step 5) and whether each package is published yet.

It's safe to re-run: existing repos are left alone.

## 2. Push nextshop-infra

From the workspace root. The root `.gitignore` already excludes `packages/`, `zones/`, `services/`, the root lockfile
and `node_modules/`, so only infra files go in. `.gitattributes` is always the first commit
([local-dev.md](local-dev.md#line-endings-coreautocrlf-vs-gitattributes)).

```sh
git init -b main
git add .gitattributes && git commit -m "chore: enforce LF line endings"
git add -A && git commit -m "feat: NextShop infra"
git remote add origin https://github.com/dmitra088/nextshop-infra.git
git push -u origin main
```

## 3. Push the two kits

Each kit needs its own lockfile for CI's `npm ci`. The kits depend on nothing from `@dmitra088`, so this works before
anything is published:

```sh
npm run lock-sync -- --only web-kit,service-kit
```

Then, for `packages/web-kit` (repo `nextshop-web-kit`) and `packages/service-kit` (repo `nextshop-service-kit`):

```sh
cd packages/web-kit
git init -b main
git add .gitattributes && git commit -m "chore: enforce LF line endings"
git add -A && git commit -m "feat: initial import"
git remote add origin https://github.com/dmitra088/nextshop-web-kit.git
git push -u origin main
```

## 4. Tag v0.1.0: release.yml publishes

The kits' `package.json` versions are already `0.1.0`. `release.yml` runs on `v*` tags, refuses a tag that doesn't
equal `v` + the package version, then builds, tests and runs `npm publish` to GitHub Packages with the workflow's
`GITHUB_TOKEN` (`packages: write`).

```sh
git tag v0.1.0
git push origin v0.1.0
gh run watch -R dmitra088/nextshop-web-kit        # pick the release run
```

Do the same in `packages/service-kit`. When both runs are green, the packages appear under
https://github.com/dmitra088?tab=packages. Re-running `node scripts/bootstrap-github.mjs --dry-run` now shows them as
`[published]`.

## 5. MANUAL: grant the consumers Read access to each package

There's no API for this, so it's two minutes of clicking. For each package:

1. Open the package's settings:
   - https://github.com/users/dmitra088/packages/npm/nextshop-web-kit/settings
   - https://github.com/users/dmitra088/packages/npm/nextshop-service-kit/settings

   (or https://github.com/dmitra088?tab=packages → the package → **Package settings** in the right-hand column).
2. Under **Manage Actions access**, click **Add repository**, select the repos below, and set each one's role to
   **Read**.

| Package | Add with Read |
|---|---|
| `@dmitra088/nextshop-web-kit` | nextshop-storefront, nextshop-checkout, nextshop-account, nextshop-admin, **nextshop-infra** (its CI's routes check reads web-kit's `ZONES`) |
| `@dmitra088/nextshop-service-kit` | nextshop-auth-service, nextshop-catalog-service, nextshop-order-service |

Granting all eight repos on both packages also works; it's just broader than needed. The publishing repo has access
already. Dependabot doesn't get this access, so the consumers' `dependabot.yml` ignores `@dmitra088/*`
([contracts.md](contracts.md#9-ci)).

Without this step the consumers' `npm ci` fails with `403 Forbidden` (or `404`) from `npm.pkg.github.com`.

## 6. Lock-sync the consumers

Each consumer commits its own `package-lock.json`, resolved from GitHub Packages exactly as its CI will see it. (The
workspace links the kits from `packages/` instead, so the root lockfile can't be used.)

```sh
npm run lock-sync -- --dry-run
npm run lock-sync
```

For each nested repo it runs `npm install --package-lock-only --workspaces=false --ignore-scripts` inside the repo, using
`NODE_AUTH_TOKEN` (or `gh auth token`). The summary must show every consumer as `ok`, with
`nextshop-web-kit@0.1.0` / `nextshop-service-kit@0.1.0` **from npm.pkg.github.com**. If a repo has no `.npmrc` mapping
`@dmitra088` to GitHub Packages, the script warns and borrows the root one; add the file to that repo, because its CI and
Docker build need it too.

## 7. Push the consumers and run CI

For each of the four zones and three services, as in step 3 (`.gitattributes` first):

| Folder | Repo |
|---|---|
| `zones/storefront` | nextshop-storefront |
| `zones/checkout` | nextshop-checkout |
| `zones/account` | nextshop-account |
| `zones/admin` | nextshop-admin |
| `services/auth-service` | nextshop-auth-service |
| `services/catalog-service` | nextshop-catalog-service |
| `services/order-service` | nextshop-order-service |

`ci.yml` runs on pull requests and on manual dispatch, so pushing to `main` doesn't start it. Run it once per repo to
prove a clean clone builds:

```sh
gh workflow run ci.yml -R dmitra088/nextshop-storefront
gh run watch -R dmitra088/nextshop-storefront
```

Pushing `main` does trigger `deploy.yml`, but its job is skipped until the repo variable `DEPLOY_ENABLED` is `true`
(set in [deploy.md](deploy.md)), so nothing deploys yet.

Run nextshop-infra's CI the same way (`gh workflow run ci.yml -R dmitra088/nextshop-infra`); its routes contract check
needs the web-kit access from step 5.

`mobile` (nextshop-mobile) uses neither kit, so it can go up at any point in the same way (`.gitattributes` first), with
one CI run afterwards.

## 8. Check nextshop-infra's Actions access

Only while `nextshop-infra` is private; a public one has no access setting (step 1). Step 1 already set it, but
confirm it, because every app's deploy depends on it:

```sh
gh api repos/dmitra088/nextshop-infra/actions/permissions/access
# {"access_level":"user"}
```

In the UI: nextshop-infra → **Settings → Actions → General → Access** → "Accessible from repositories owned by the
user 'dmitra088'". If it says otherwise (for example because the repo was still empty in step 1), set it there or run:

```sh
gh api -X PUT repos/dmitra088/nextshop-infra/actions/permissions/access -f access_level=user
```

## Done when

- All eleven repos exist and have `main` pushed.
- Both packages are published at 0.1.0, with the access from step 5.
- `ci.yml` is green in all eleven repos.
- `nextshop-infra`'s Actions access is `user`, if it's private.

Next: [deploy.md](deploy.md) stands up AWS. Later kit releases follow
[runbooks.md](runbooks.md#release-a-kit-and-roll-it-out).
