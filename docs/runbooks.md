# Runbooks

Routine production tasks, each with exact commands. Production is one EC2 instance running Docker Compose
([architecture.md](architecture.md)); the CloudFront domain is written `dXXXX.cloudfront.net` below.

## Open a shell on the host

There's no SSH. Port 22 is closed and there are no keys; access is through SSM Session Manager.

1. AWS console (region **ap-south-1**) → **EC2 → Instances** → the `nextshop` instance → **Connect** → **Session
   Manager** → **Connect**.
2. In the browser terminal:

```sh
sudo -i
cd /opt/nextshop
alias dc='docker compose --env-file /srv/nextshop/images.env'
dc ps
```

Every `docker compose` command on the host needs `--env-file /srv/nextshop/images.env`, which supplies `ECR_REGISTRY`
and the image tags; the `dc` alias above saves typing it. The examples below assume that shell.

Host layout:

| Path | What |
|---|---|
| `/opt/nextshop/` | Copy of the repo's `deploy/` folder: `compose.yml`, `Caddyfile`, `bin/*.sh`, `postgres/`. `sync.sh` overwrites it, so edit the repo, not the host. |
| `/srv/nextshop/` | The data volume (10 GB gp3, snapshotted when the stack replaces or deletes it): `pgdata/`, `caddy/`, `env/` (0700), `images.env` |
| `/srv/nextshop/env/<app>.env` | Rendered from SSM by `render-env.sh`, mode 0600 |
| `/srv/nextshop/images.env` | `ECR_REGISTRY` and one `<APP>_TAG` per deployed app; only `deploy.sh` writes tags |

## Check health

From anywhere:

```sh
for p in /healthz /checkout-static/healthz /account-static/healthz /admin-static/healthz /api/auth/ok; do
  curl -s "https://dXXXX.cloudfront.net$p"; echo
done
```

Each zone answers `{"ok":true,"service":"…","sha":"…"}` with the deployed commit; auth-service answers `{"ok":true}`.
On the host, `dc ps` shows each container's health. The `smoke` workflow in nextshop-infra checks `/`, `/cart`,
`/account` (307 to `/login`), `/admin/login` and `/api/auth/ok` daily at 02:17 UTC, or whenever you run it.

## Add an admin

Admins can only be created from the command line, never over HTTP. The password is asked for in a hidden prompt (at
least 12 characters); there's no `--password` flag, so it never lands in shell history or SSM logs.

**Locally:**

```sh
npm run admin:create -- --email admin@example.com --name "Shop Admin"
```

**In production** (host shell):

```sh
dc exec -it auth-service node dist/scripts/create-admin.js --email admin@example.com --name "Shop Admin"
```

Then sign in at `https://dXXXX.cloudfront.net/admin/login`.

- Use an email that isn't a tester's Google login. Account linking is off, so an email is either a password account or a
  Google account.
- Admins don't need to be on the customer allowlist; the CLI bypasses it.
- In the SES sandbox, an admin can only receive a password-reset email if their address is verified in SES (see
  [Let a customer in](#let-a-customer-in), step 3).

## Remove admin rights or a user

The admin plugin's set-role, create-user, impersonate, set-user-password and remove-user endpoints are disabled over
HTTP, so this is SQL. Better Auth's
tables are `"user"`, `session`, `account` and `verification`, with camelCase columns:

```sh
dc exec postgres psql -U postgres -d auth_db
```

```sql
-- Take admin rights away (the user stays, as a customer):
UPDATE "user" SET role = 'user' WHERE email = 'someone@example.com';

-- Sign them out everywhere:
DELETE FROM session WHERE "userId" = (SELECT id FROM "user" WHERE email = 'someone@example.com');

-- Delete the user completely:
DELETE FROM session WHERE "userId" = (SELECT id FROM "user" WHERE email = 'someone@example.com');
DELETE FROM account WHERE "userId" = (SELECT id FROM "user" WHERE email = 'someone@example.com');
DELETE FROM "user" WHERE email = 'someone@example.com';
```

A deleted customer can't come back if their email is no longer on the allowlist.

## Let a customer in

1. **Allowlist.** Change the SSM parameter `/nextshop/prod/customer-allowlist` (the whole comma-separated list,
   case-insensitive). Either run `bash cloudshell-secrets.sh --overwrite` in CloudShell and answer `y` only for
   `customer-allowlist`, or edit it in **Systems Manager → Parameter Store**, or:

   ```sh
   aws ssm put-parameter --name /nextshop/prod/customer-allowlist --type SecureString --overwrite \
     --value 'priya@example.com,sam@example.com,new.person@example.com'
   ```

2. **Apply it.** Run **sync-host** in nextshop-infra (Actions → sync-host → Run workflow), or `sudo
   /opt/nextshop/bin/sync.sh` on the host. That re-renders the env files. Then recreate auth-service so it reads them:

   ```sh
   dc up -d --no-deps --force-recreate --wait auth-service
   ```

3. **SES sandbox.** While SES is in the sandbox it only delivers to verified addresses. For the customer to get
   password-reset emails, verify their address: **SES → Identities → Create identity → Email address**, or
   `aws sesv2 create-email-identity --email-identity new.person@example.com`. They click the link AWS emails them.

Google needs no change: its Testing mode isn't the gate, the allowlist is ([google-oauth.md](google-oauth.md)).

## Rotate BETTER_AUTH_SECRET

What the secret does:

- It **signs session cookies**. When auth-service starts with a new current secret, every existing session cookie
  stops verifying: **everyone is signed out once**. That's unavoidable, and it's the point if the secret leaked.
- It **encrypts stored data**, here the Google OAuth tokens (`encryptOAuthTokens: true`). Better Auth 1.7 keeps that
  readable across rotations with **versioned secrets**: `BETTER_AUTH_SECRETS=<version>:<secret>,…`. The first entry
  is current (new signatures and encryption); the rest only decrypt. `BETTER_AUTH_SECRET` stays as the legacy key for
  data encrypted before the first versioned rotation.

`deploy/bin/render-env.sh` copies the optional SSM parameter `/nextshop/prod/better-auth-secrets` into
`auth-service.env` as `BETTER_AUTH_SECRETS` (left out while it doesn't exist).

**Production:**

1. In CloudShell, create the versioned list with a fresh secret. Hex keeps it free of commas, colons and quotes:

   ```sh
   aws ssm put-parameter --name /nextshop/prod/better-auth-secrets --type SecureString \
     --value "1:$(openssl rand -hex 32)"
   ```

   Leave `/nextshop/prod/better-auth-secret` as it is: it's now the legacy key.
2. Run **sync-host**, then on the host `dc up -d --no-deps --force-recreate --wait auth-service`.
3. Check `dc logs --tail 50 auth-service` for secret warnings, and sign in again.

**Later rotations** put the new secret first and keep the older ones after it, for example
`2:<new>,1:<previous>`. Read the current value with
`aws ssm get-parameter --name /nextshop/prod/better-auth-secrets --with-decryption --query Parameter.Value --output text`,
prepend `<n+1>:$(openssl rand -hex 32),`, `put-parameter --overwrite`, sync, recreate auth-service. Drop an old version
once nothing encrypted with it matters: Better Auth re-encrypts a user's Google tokens on their next Google sign-in.

**Locally**, do the same in `services/auth-service/.env` (`BETTER_AUTH_SECRETS=1:<hex>`) and restart `npm run dev`.

If versioned secrets aren't wired up and you just replace `better-auth-secret`, everyone is signed out and stored
Google tokens can no longer be decrypted. NextShop never calls Google APIs with them, and the next Google sign-in
stores fresh ones, so that's an acceptable fallback in an emergency.

## Rotate database passwords

Passwords live in SSM: `postgres-password` (superuser), `auth-db-password`, and in Phase 2 `catalog-db-password` and
`order-db-password`. `deploy/postgres/ensure.sh` runs on every sync and sets each role's password from SSM, so rotation
is: change SSM, sync, recreate the app.

1. In CloudShell, run `bash cloudshell-secrets.sh --overwrite` and answer `y` only for `auth-db-password`; it generates
   the new value and never shows it. Or directly (also never printed):

   ```sh
   aws ssm put-parameter --name /nextshop/prod/auth-db-password --type SecureString --overwrite \
     --value "$(openssl rand -hex 24)"
   ```

2. Run **sync-host** (or `sudo /opt/nextshop/bin/sync.sh`). It re-renders `postgres.env` and `auth-service.env`,
   recreates Postgres if its env changed (a few seconds without the database), and runs `ensure.sh`, which applies the
   new password.
3. Straight away, recreate the app that uses that role, because its next new database connection needs the new
   password:

   ```sh
   dc up -d --no-deps --force-recreate --wait auth-service
   ```

4. Check: `curl -s https://dXXXX.cloudfront.net/api/auth/ok`, then sign in.

For `postgres-password` there's no app to recreate; `ensure.sh` changes the superuser's password and the backup and
restore scripts connect through the container's local socket.

## Rotate the Google client secret

See [google-oauth.md](google-oauth.md#rotating-the-client-secret): add a second secret in Google, update
`/nextshop/prod/google-client-secret`, run sync-host, recreate auth-service, then delete the old secret in Google.

## Restore a backup

Every night `deploy/bin/backup.sh` (cron) writes `pg_dumpall` output to `s3://<bucket>/backups/<YYYY-MM-DD>.sql.gz`.
The bucket is versioned, keeps backups for 30 days, and the instance can add objects but not delete them. The bucket
name is in the stack outputs and in SSM `/nextshop/prod/bucket`.

On the host:

```sh
sudo /opt/nextshop/bin/restore.sh               # list the backups
sudo /opt/nextshop/bin/restore.sh latest        # or a date: 2026-10-16, or a key: backups/2026-10-16.sql.gz
```

It asks you to type `restore`, then stops auth-service (and the Phase 2 services), closes remaining connections, replays
the dump (which drops and recreates the app databases and roles), re-applies the current SSM passwords with
`ensure.sh`, and starts the services again. Caddy and the zones keep running; sign-in is unavailable for about a
minute. Sessions created after the backup are gone, so some people will need to sign in again.

- **Before a risky change**, take a backup by hand: `sudo /opt/nextshop/bin/backup.sh`. It writes today's key; S3
  versioning keeps the earlier upload of the same day.
- **To copy a backup to your PC**, in CloudShell run `aws s3 cp s3://<bucket>/backups/2026-10-16.sql.gz .`, then
  **Actions → Download file**.
- **If the instance is replaced**, the data volume carries on (or comes back from its snapshot). If the data itself is
  lost, run sync-host on the fresh volume, deploy auth-service, then restore the latest backup.

## Inspect logs

```sh
dc ps                                   # state and health of every container
dc logs --tail 200 auth-service
dc logs -f --since 10m storefront       # follow; Ctrl+C to stop
dc logs --tail 100 caddy
journalctl -u docker --since "1 hour ago"
```

- Containers use Docker's `local` log driver, capped at 10 MB × 3 files each. Logs stay on the instance; they aren't
  shipped to CloudWatch, on purpose (cost).
- auth-service and the other services log JSON (pino). Pipe through `grep` or `jq` when digging.
- Output of deploys and host syncs is in **Systems Manager → Run Command → Command history** and in the GitHub Actions
  run that sent them.
- Host logs: `/var/log/nextshop-backup.log` (the nightly backup at 02:00 IST) and `/var/log/nextshop-bootstrap.log`
  (the instance's first boot). Both rotate weekly.

## Check memory

The instance has 2 GiB of RAM and a 2 GB swapfile (swappiness 10). Each container has a cap:

| Container | Cap | Node heap |
|---|---|---|
| storefront, checkout, account, admin | 256 MB each | `--max-old-space-size=160` |
| auth-service | 192 MB | `--max-old-space-size=128` |
| postgres | 384 MB (`shared_buffers=64MB`, `max_connections=40`) | — |
| caddy | 64 MB | — |
| catalog-service, order-service (Phase 2) | 128 MB each | `--max-old-space-size=96` |

```sh
docker stats --no-stream                # MEM USAGE / LIMIT per container
free -m                                 # RAM and swap for the whole box
swapon --show
docker inspect --format '{{.Name}} oom={{.State.OOMKilled}} restarts={{.RestartCount}}' $(docker ps -aq)
```

A container that keeps restarting with `oom=true` needs a bigger cap. Raise `mem_limit` and `--max-old-space-size`
together in `deploy/compose.yml` (keep the heap at about 60–65% of the cap), push, let sync-host ship it, then recreate
that container. If the whole box swaps heavily (`free -m` shows swap climbing and the site slows), the realistic fixes
are fewer concurrent zones or a t4g.medium.

## Redeploy or roll back an app

- **Redeploy the current commit:** in the app's repo, **Actions → deploy → Run workflow** on `main`.
- **Roll back through GitHub:** open an earlier successful deploy run and **Re-run all jobs**. It builds that commit
  again and deploys tag `sha-<commit>`.
- **Roll back on the host** (fastest; the image must still be in ECR, which keeps each app's last 5):

  ```sh
  cat /srv/nextshop/images.env                                # current tags
  aws ecr describe-images --repository-name nextshop/storefront \
    --query 'sort_by(imageDetails,&imagePushedAt)[-5:].imageTags' --output text
  sudo /opt/nextshop/bin/deploy.sh storefront sha-1a2b3c4
  ```

  `deploy.sh` waits for the container to turn healthy and puts the previous tag back if it doesn't. The next push to
  `main` deploys forward again, so revert the bad commit in the repo too.

## Pause deploys

```sh
node scripts/set-repo-vars.mjs --disable    # DEPLOY_ENABLED=false on the deployable repos
node scripts/set-repo-vars.mjs              # back on
```

Pushes to `main` then skip the deploy job. Nothing on the host changes.

## Release a kit and roll it out

Kit versions change only in a release commit, and the consumers move to the new version straight after, so the
workspace keeps linking the local kit ([local-dev.md](local-dev.md#working-on-the-kits)).

1. In the kit's repo (say `packages/web-kit`), with the changes committed:

   ```sh
   npm version 0.2.0 --workspaces=false     # bumps package.json and package-lock.json, commits, tags v0.2.0
   git push --follow-tags
   gh run watch -R dmitra088/nextshop-web-kit
   ```

   `release.yml` checks that the tag matches the version, tests, and publishes to GitHub Packages.
2. From the workspace root:

   ```sh
   node scripts/bump-kit.mjs web-kit 0.2.0 --dry-run
   node scripts/bump-kit.mjs web-kit 0.2.0       # exact pin in every consumer, then lock-sync for them
   npm install                                   # NODE_AUTH_TOKEN set; relinks the local kit
   ```

3. Commit `package.json` and `package-lock.json` in each consumer and push. Each push to `main` deploys that app.

## GitHub Actions minutes

All ten repos are private on GitHub Free, which includes **2,000 Actions minutes a month** for the whole account,
plus 500 MB of Packages storage. Each job is billed per started minute. If the minutes run out, private-repo
workflows stop until the next month unless you add a payment method with a spending limit.

**Check usage:** github.com → your avatar → **Settings → Billing and licensing → Usage**, filtered to Actions. The
deploy workflow runs on `ubuntu-24.04-arm`; check how its minutes are counted there after the first few deploys.

**Where minutes go:**

| Workflow | When it runs | Rough cost |
|---|---|---|
| App and kit `ci.yml` | Pull requests and manual runs only; skips docs-only changes; cancels superseded runs | 3–5 min per run |
| `deploy-app.yml` (via each app's `deploy.yml`) | Every push to `main` of a repo with `DEPLOY_ENABLED=true` | 5–10 min per deploy |
| Kit `release.yml` | `v*` tags only | 2–3 min |
| nextshop-infra `ci.yml` | Pull requests and manual runs | 2–3 min |
| `sync-host.yml`, `stack-deploy.yml` | Manual, and pushes to `deploy/**` (sync) | 1–3 min |
| `smoke.yml` | Daily at 02:17 UTC, and by hand | about 1 min per run, so about 30 min a month |
| Dependabot | Monthly, grouped, so a few PRs a month (each runs CI) | a few CI runs |

Twenty deploys, a dozen PRs and the daily smoke test come to roughly 250–350 minutes a month, well inside the
allowance.

**If it runs short:**

- Batch changes: every push to `main` is a full arm64 image build and deploy.
- Keep catalog-service and order-service deploys off until Phase 2 (they are by default).
- Make `smoke.yml`'s schedule weekly instead of daily.
- Don't re-run whole workflows to retry one flaky step; fix the cause.
- As a last resort, add a payment method with a small spending limit, or make the repos public (Actions minutes are
  free for public repos).
