# Runbooks

Routine production tasks, each with exact commands. On AWS, production is one EC2 instance running Docker Compose
([architecture.md](architecture.md)); the CloudFront domain is written `dXXXX.cloudfront.net` below. The CloudShell
commands pass `--region ap-south-1`: CloudShell otherwise uses whatever region the console is set to, and the host
reads its parameters only from ap-south-1. `cloudshell-secrets.sh` uses the console's region, so check the region it
prints before you confirm.

> These are for the AWS host. While the live demo runs on the Oracle Cloud VM, its tasks (SSH, secrets, backups,
> deploys) are in [deploy/vps/README.md](../deploy/vps/README.md).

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
and the image tags; the `dc` alias above saves typing it. The examples below assume that shell. To check the host
without a shell, run sync-host and read the host report at the end of its output ([Check health](#check-health)).

Host layout:

| Path | What |
|---|---|
| `/opt/nextshop/` | Copy of the repo's `deploy/` folder: `compose.yml`, `Caddyfile`, `bin/*.sh`, `postgres/`, `systemd/`. `sync.sh` overwrites it, so edit the repo, not the host. |
| `/srv/nextshop/` | The data volume (10 GB gp3, snapshotted when the stack replaces or deletes it): `pgdata/`, `caddy/`, `env/` (0700), `images.env` |
| `/srv/nextshop/env/<app>.env` | Rendered from SSM by `render-env.sh`, mode 0600 |
| `/srv/nextshop/images.env` | `ECR_REGISTRY` and one `<APP>_TAG` per deployed app; only `deploy.sh` writes tags |
| `/etc/systemd/system/docker.service.d/10-nextshop-data.conf` | Makes Docker require the data volume, so it never starts without `/srv/nextshop` mounted. `sync.sh` installs it from `deploy/systemd/`. |
| `/etc/systemd/system/nextshop-imds-guard.service` | Re-applies the IMDS guard just before Docker starts ([The IMDS guard](#the-imds-guard)). `sync.sh` installs and enables it. |

## Check health

From anywhere:

```sh
# Git Bash or CloudShell
for p in /healthz /checkout-static/healthz /account-static/healthz /admin-static/healthz /api/auth/ok; do
  curl -s "https://dXXXX.cloudfront.net$p"; echo
done
```

Each zone answers `{"ok":true,"service":"…","sha":"…"}` with the deployed commit; auth-service answers `{"ok":true}`.
On the host, `dc ps` shows each container's health. The `smoke` workflow in nextshop-infra checks `/`, `/cart`,
`/account` (307 to `/login`), `/admin/login` and `/api/auth/ok` daily at 02:17 UTC, or whenever you run it.

**The host report.** `deploy/bin/report.sh` prints the host's state, without secrets, and every sync ends with it. So
the easiest way to read it is **nextshop-infra → Actions → sync-host → Run workflow** (safe at any time): in the run,
open the step **Run nextshop-sync on the host** and expand **host output**; the report is the `== …` sections just
before `sync complete`. In a host shell: `sudo bash /opt/nextshop/bin/report.sh`.

| Section | What it shows | Healthy |
|---|---|---|
| `first-boot setup` | Whether the user-data's last step created `/var/lib/nextshop/bootstrap-complete`, and when | `complete (<time>)` |
| `disks` | Where the data volume is mounted, disk use of `/` and `/srv/nextshop`, and the mounts Docker waits for | `/srv/nextshop` mounted (xfs); `docker waits for: /srv/nextshop`; room to spare on both disks |
| `memory` | `free -m` for the whole box | Swap mostly unused |
| `containers` | Every container, stopped and Phase 2 ones included, with its state, health and image tag | Each deployed app `running` and `(healthy)`, at the tag you expect |
| `memory per container` | `docker stats` against the caps (caddy 64 MB, postgres 384 MB, auth-service 192 MB, zones 256 MB), then each container's restart count and OOM-kill flag | Usage under the cap; `restarts=0 oom_killed=false` ([Check memory](#check-memory)) |
| `IMDS guard` | The `NEXTSHOP-IMDS` chain, the `DOCKER-USER` jump, and a metadata request from storefront and from auth-service | `storefront: IMDS blocked` and `auth-service: IMDS reachable (HTTP 200)`; `not running` before the first deploys ([The IMDS guard](#the-imds-guard)) |
| `latest backups` | The newest three objects under `s3://<bucket>/backups/` | One a night, with similar sizes; `none yet` before the first night ([Restore a backup](#restore-a-backup)) |

If a sync stops before the report, the error and anything printed with it are in the run's **host errors** group:

- `the first-boot setup didn't finish`: the instance's first boot failed partway (there's no
  `/var/lib/nextshop/bootstrap-complete`), and the end of `/var/log/nextshop-bootstrap.log` is printed above the error. Fix the cause, re-run the setup in a host shell with
  `sudo bash /var/lib/cloud/instance/scripts/part-001` (it's safe to repeat), then run sync-host again.
- `/srv/nextshop is not a mounted volume`: Docker doesn't start without the data volume, on purpose (Postgres would
  otherwise create an empty database on the root disk). In **EC2 → Volumes**, `nextshop-data` must be attached to the
  `nextshop` instance. Then, in a host shell, `mount /srv/nextshop && systemctl start docker`, and run sync-host again.
- `SSM parameter /nextshop/prod/<name> is missing`, or for half a Google client
  `set both google-client-id and google-client-secret, or neither`: fix the parameters with `bash cloudshell-secrets.sh`
  in CloudShell (`--overwrite` to change existing values), then run sync-host again. The stack itself creates
  `public-url`, `origin-verify` and `mail-from`.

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
   aws ssm put-parameter --region ap-south-1 --name /nextshop/prod/customer-allowlist --type SecureString \
     --overwrite --value 'priya@example.com,sam@example.com,new.person@example.com'
   ```

2. **Apply it.** Run **sync-host** in nextshop-infra (Actions → sync-host → Run workflow), or `sudo
   /opt/nextshop/bin/sync.sh` on the host. That re-renders the env files. Then recreate auth-service so it reads them:

   ```sh
   dc up -d --no-deps --force-recreate --wait auth-service
   ```

3. **SES sandbox.** While SES is in the sandbox it only delivers to verified addresses. For the customer to get
   password-reset emails, verify their address, typed in lowercase (Better Auth stores and mails addresses in
   lowercase, and SES matches verified addresses exactly): **SES → Identities → Create identity → Email address**, or
   `aws sesv2 create-email-identity --region ap-south-1 --email-identity new.person@example.com`. They click the link
   AWS emails them. It expires after 24 hours; to send another, open the address under **SES → Identities** and
   choose **Resend**. If the sender is a webmail address such as gmail.com, some reset mail lands in spam (it can't
   pass DMARC when sent through SES), so tell them to check there.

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
   aws ssm put-parameter --region ap-south-1 --name /nextshop/prod/better-auth-secrets --type SecureString \
     --value "1:$(openssl rand -hex 32)"
   ```

   Leave `/nextshop/prod/better-auth-secret` as it is: it's now the legacy key.
2. Run **sync-host**, then on the host `dc up -d --no-deps --force-recreate --wait auth-service`.
3. Check `dc logs --tail 50 auth-service` for secret warnings, and sign in again.

**Later rotations** put the new secret first and keep the older ones after it, for example `2:<new>,1:<previous>`.
Read the current value, prepend `<n+1>:$(openssl rand -hex 32),`, `put-parameter --overwrite`, sync, recreate
auth-service:

```sh
aws ssm get-parameter --region ap-south-1 --name /nextshop/prod/better-auth-secrets --with-decryption \
  --query Parameter.Value --output text
```

Drop an old version once nothing encrypted with it matters: Better Auth re-encrypts a user's Google tokens on their
next Google sign-in.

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
   aws ssm put-parameter --region ap-south-1 --name /nextshop/prod/auth-db-password --type SecureString --overwrite \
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

auth-service reads the Google client from `/srv/nextshop/env/auth-service.env`. Only a sync writes that file, and a
container reads it only when it's created, so a new value takes effect after three steps: SSM, a sync, a recreate.
Updating SSM alone, or restarting auth-service, changes nothing. The same steps add the Google client after launch or
switch to another client.

1. **Google:** in the client, choose **Add secret** and copy it
   ([google-oauth.md](google-oauth.md#rotating-the-client-secret)). Both secrets now work.
2. **SSM:** in CloudShell, run `bash cloudshell-secrets.sh --overwrite`, answer `y` only for `google-client-secret`,
   and paste the new secret (it isn't echoed). For another client, replace `google-client-id` too.
3. **Sync:** run **sync-host**. It re-renders `auth-service.env`; the running container still has the old value.
4. **Recreate auth-service.** In a host shell, redeploy its current tag:

   ```sh
   sudo /opt/nextshop/bin/deploy.sh auth-service "$(sed -n 's/^AUTH_SERVICE_TAG=//p' /srv/nextshop/images.env)"
   ```

   Because the env file changed, this recreates the container, and `deploy.sh` waits for it to turn healthy. Without
   a shell, run auth-service's **Deploy** workflow on `main` instead; it rebuilds `main` and recreates the container
   the same way.
5. **Check, then clean up.** In Google, **Disable** (don't delete) the old secret, wait a few minutes, and sign in with
   Google in a private window. If that works, auth-service is on the new secret: delete the old one. If it fails,
   enable the old secret again and go through steps 2–4.

## Change the reset-email sender

Password-reset mail is sent as the stack parameter `MailFromAddress`. The stack makes that address the SES identity,
the only sender the instance role may use, and the SSM parameter `/nextshop/prod/mail-from` (`NextShop <address>`),
which `render-env.sh` copies into auth-service's `MAIL_FROM`. `cloudshell-secrets.sh` doesn't set it, and stack-deploy
keeps parameter values, so change it with a console update:

1. **CloudFormation → Stacks → nextshop → Update stack → Make a direct update → Use existing template → Next.** Set
   `MailFromAddress` to the new address, in lowercase (the template refuses capitals), and leave the rest as it is.
   **Next**, **Next**, tick the IAM acknowledgement, **Submit**. This replaces the SES identity and updates the
   parameter and the instance role's send permission; the instance itself isn't touched.
2. SES emails the new address a verification link. Click it within 24 hours; after that, open the address under
   **SES → Identities** and choose **Resend**.
3. Run **sync-host**, then on the host `dc up -d --no-deps --force-recreate --wait auth-service`.
4. Request a password reset to check.

Reset mail fails from step 1 until steps 2 and 3 are done: auth-service still sends as the old address, which the role
no longer allows, and the new address isn't verified yet.

## Restore a backup

Every night at 02:00 IST, `deploy/bin/backup.sh` (cron) dumps the cluster with `pg_dumpall` into a private temp file on
the data volume and checks that the dump ends with pg_dumpall's closing comment (`PostgreSQL database cluster dump
complete`). Only then does it upload it, as `s3://<bucket>/backups/<YYYY-MM-DD>.sql.gz`. The date is UTC, so the
02:00 IST backup of 17 October is `2026-10-16.sql.gz`. A failed or incomplete dump fails the run, uploads nothing and
leaves the earlier backups as they were; the reason is in `/var/log/nextshop-backup.log`. The bucket is versioned,
keeps backups for 30 days, and the instance can add objects but not delete them. The bucket name is in the stack
outputs and in SSM `/nextshop/prod/bucket`.

On the host:

```sh
sudo /opt/nextshop/bin/restore.sh               # list the backups
sudo /opt/nextshop/bin/restore.sh latest        # or a date: 2026-10-16, or a key: backups/2026-10-16.sql.gz
```

First it checks that the backup exists: with none yet, `latest` says `no backups in s3://…/backups/`, and a date
without one says `no backup at s3://…/backups/<date>.sql.gz`. Then it asks you to type `restore`, downloads the dump,
and refuses it, with nothing changed, if the closing comment is missing. Only after that does it stop auth-service (and
the Phase 2 services), close remaining connections, replay the dump (which drops and recreates the app databases and
roles), re-apply the current SSM passwords with `ensure.sh`, and start the services again. Caddy and the zones keep
running; sign-in is unavailable for about a minute. Sessions created after the backup are gone, so some people will
need to sign in again.

- **Before a risky change**, take a backup by hand: `sudo /opt/nextshop/bin/backup.sh`. It shares its key with that
  day's nightly run (the UTC date), and whichever runs later replaces the other; the bucket keeps the replaced upload
  only as an older version, which the host can't read. To keep the manual backup restorable, copy it to a key of its
  own in CloudShell, and restore it later with `restore.sh backups/2026-10-16-before-upgrade.sql.gz`:

  ```sh
  aws s3 cp s3://<bucket>/backups/2026-10-16.sql.gz s3://<bucket>/backups/2026-10-16-before-upgrade.sql.gz
  ```

- **To copy a backup to your PC**, in CloudShell run `aws s3 cp s3://<bucket>/backups/2026-10-16.sql.gz .`, then
  **Actions → Download file**.
- **If a night has no backup** (the host report's `latest backups` shows the newest three), read
  `/var/log/nextshop-backup.log`: a good run ends with `backup complete: …`, a failed one with the error.
- **If the instance is replaced**, the data volume carries on (or comes back from its snapshot), but the new instance
  has no images or containers, so the site answers 502 until the apps are back. Run sync-host, then redeploy each app
  at the tag `images.env` recorded, auth-service first. The tags must still be in ECR (the last 5 per app); if one
  isn't, run that repo's deploy workflow instead.

  ```sh
  grep _TAG /srv/nextshop/images.env                       # AUTH_SERVICE_TAG=sha-…, STOREFRONT_TAG=sha-…, …
  sudo /opt/nextshop/bin/deploy.sh auth-service <AUTH_SERVICE_TAG value>
  sudo /opt/nextshop/bin/deploy.sh storefront <STOREFRONT_TAG value>      # then checkout, account and admin
  ```

  If the data itself is lost, run sync-host on the fresh volume, deploy auth-service, then restore the latest backup.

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
  run that sent them. A sync's output ends with the host report ([Check health](#check-health)).
- Host logs: `/var/log/nextshop-backup.log` (the nightly backup at 02:00 IST; a good run ends with `backup complete`)
  and `/var/log/nextshop-bootstrap.log` (the instance's first boot). Only the backup log rotates (weekly); the
  bootstrap log is written once and kept whole.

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

The host report ([Check health](#check-health)) shows the same figures. A container that keeps restarting with
`oom=true` needs a bigger cap. Raise `mem_limit` and `--max-old-space-size` together in `deploy/compose.yml` (keep the
heap at about 60–65% of the cap), push, let sync-host ship it, then recreate that container. If the whole box swaps
heavily (`free -m` shows swap climbing and the site slows), the realistic fixes are fewer concurrent zones or a
t4g.medium, which needs the paid plan and a template change
([backend/deployment.md](backend/deployment.md#switch-to-t4gmedium)).

## The IMDS guard

The instance role, `nextshop-instance`, can decrypt every `/nextshop/prod` secret, read the database backups and send
mail as the shop. Code on the instance gets the role's credentials from the instance metadata service (IMDS) at
`169.254.169.254`, and the stack lets containers reach it (hop limit 2) because auth-service needs the role to send
reset mail through SES. Nothing else in a container needs it, and the zones face the internet, so
`deploy/bin/imds-guard.sh` lets only auth-service through:

- `deploy/compose.yml` gives the project network the subnet `172.30.0.0/24`, hands out automatic addresses from
  `172.30.0.128/25`, and pins auth-service to `172.30.0.10`.
- The iptables chain `NEXTSHOP-IMDS` returns for `172.30.0.10` and drops everything else. Docker's `DOCKER-USER`
  chain, which filters traffic forwarded from containers, jumps to it for `169.254.169.254`.

So the zones, Caddy and Postgres can't obtain the role's credentials. Caddy and Postgres also run without raw sockets
(`cap_drop: NET_RAW`; the node apps drop every capability), so none of them can forge auth-service's address. The host
itself (the AWS CLI in the host scripts, the SSM agent) is unaffected: its own traffic doesn't pass through
`DOCKER-USER`.

iptables rules are lost on reboot, so two things apply the guard, and both are idempotent:
`nextshop-imds-guard.service` runs `imds-guard.sh` just before Docker starts (Docker restarts the containers before it
reports ready, so running after it would leave a window; the script creates `DOCKER-USER` itself, and Docker keeps an
existing chain's rules), and every sync runs it before starting any container. A sync also puts back a chain that was
changed by hand.

**Check it.** The host report's `IMDS guard` section ([Check health](#check-health)) shows the chain, the jump, and a
metadata request from storefront (`IMDS blocked`) and from auth-service (`IMDS reachable (HTTP 200)`). By hand, in a
host shell:

```sh
iptables -S NEXTSHOP-IMDS
iptables -S DOCKER-USER
systemctl status nextshop-imds-guard --no-pager
dc exec storefront node -e "fetch('http://169.254.169.254/latest/api/token', { method: 'PUT', headers: { 'X-aws-ec2-metadata-token-ttl-seconds': '60' }, signal: AbortSignal.timeout(2000) }).then((r) => console.log('reachable', r.status), () => console.log('blocked'))"
```

The chain should read:

```text
-N NEXTSHOP-IMDS
-A NEXTSHOP-IMDS -s 172.30.0.10/32 -j RETURN
-A NEXTSHOP-IMDS -j DROP
```

`DOCKER-USER` should include `-A DOCKER-USER -d 169.254.169.254/32 -j NEXTSHOP-IMDS`, the unit should be
`active (exited)`, and the probe should print `blocked` (run it in `auth-service` instead and it prints
`reachable 200`). If a rule is missing, `sudo bash /opt/nextshop/bin/imds-guard.sh` (or a sync) puts it back, and
`journalctl -u nextshop-imds-guard` shows why the unit didn't.

**If a future container genuinely needs AWS credentials** (say, a Phase 2 service that calls an AWS API), it gets the
whole instance role, so make that a deliberate decision. Then give it a fixed address from the low half of the subnet
in `deploy/compose.yml` (`172.30.0.2`–`172.30.0.127`, like auth-service's `ipv4_address`), add a `RETURN` rule for that
address to `deploy/bin/imds-guard.sh` (both in the chain it expects, `want`, and in the rules it writes), push to
`main` so sync-host applies it, and redeploy the service so it moves to its new address.

## Redeploy or roll back an app

Images are tagged `sha-<full 40-character commit SHA>`: the commit that was built, which the zones' health paths also
report.

- **Redeploy the current commit:** in the app's repo, **Actions → Deploy → Run workflow** on `main`. It builds and
  deploys the head of `main`, and only while the repo's `DEPLOY_ENABLED` is `true`; otherwise the job is skipped
  ([Pause deploys](#pause-deploys)). To recreate an app on the tag it already runs, run `deploy.sh` with that tag in a
  host shell, as step 4 of [Rotate the Google client secret](#rotate-the-google-client-secret) does.
- **Roll back through GitHub:** open an earlier successful deploy run and **Re-run all jobs**. It builds that commit
  again and deploys `sha-<that commit>`. GitHub allows a re-run only within 30 days of the original run; for anything
  older, use the host rollback below or revert the commit on `main`.
- **After changing `deploy-app.yml`** (a corrected constant, say), retry a failed deploy with **Re-run all jobs** or a
  new run: both use `deploy-app.yml` from `main` as it is now. **Re-run failed jobs** reuses the `deploy-app.yml` of
  the first attempt, so it fails the same way.
- **Roll back on the host** (fastest; no build). The tag must still be in ECR, which keeps each app's last 5:
  `deploy.sh` pulls it even when the host has a copy. The host keeps the current and the previous image of each app,
  so the previous tag is easy to find:

  ```sh
  cat /srv/nextshop/images.env                                                              # current tags
  docker image ls --format '{{.Repository}}:{{.Tag}}  {{.CreatedSince}}' | grep /nextshop/   # current and previous
  sudo /opt/nextshop/bin/deploy.sh storefront sha-<full 40-character commit SHA>
  ```

  For older tags, list them in CloudShell as your admin user (the instance role can pull images but not list them), or
  open **ECR → Repositories → nextshop/storefront**:

  ```sh
  aws ecr describe-images --region ap-south-1 --repository-name nextshop/storefront \
    --query 'sort_by(imageDetails,&imagePushedAt)[-5:].imageTags' --output text
  ```

  `deploy.sh` waits for the container to turn healthy and puts the previous tag back if it doesn't. It needs the full
  tag: a short SHA passes its format check but names no image, so the pull fails and nothing changes. The next push to
  `main` deploys forward again, so revert the bad commit in the repo too.

## Pause deploys

```sh
node scripts/set-repo-vars.mjs --disable    # DEPLOY_ENABLED=false on the deployable repos
node scripts/set-repo-vars.mjs              # back on
```

Pushes to `main` then skip the deploy job, and so does **Run workflow**. Nothing on the host changes.

**Paused now**, since 2026-11-20, and on purpose: the Oracle VM keeps its 2026-11-19 builds. Don't turn deploys back
on yet. While `VPS_HOST` is set every deploy goes to that VM, and the storefront's `main` can't run there: it needs
catalog-service and `CATALOG_INTERNAL_URL`, which come with the backend's B1b and B7
([backend/README.md](backend/README.md#phases)).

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

3. Commit `package.json` and `package-lock.json` in each consumer and push. Each push to `main` deploys that app
   while deploys are on; they're paused now ([Pause deploys](#pause-deploys)).

## GitHub Actions minutes

All eleven repos are public, and GitHub-hosted standard runners are free in public repos: there's no monthly quota of
minutes and no bill. Every workflow runs on `ubuntu-24.04` (x64), including the deploys to the Oracle VM, whose
`VPS_PLATFORM` is `linux/amd64`. A deploy to AWS (t4g) would build on `ubuntu-24.04-arm` (arm64) instead. In a public
repo both runners have 4 vCPUs and 16 GB.

Two limits still apply:

- **Packages storage and transfer.** The two kits are private packages, so their versions count against GitHub Free's
  500 MB of storage, which Packages shares with private repos' Actions artifacts. A kit version is well under 1 MB.
  Downloads by Actions with `GITHUB_TOKEN` are free; `npm install` on a PC (with `gh auth token`) counts against 1 GB
  of transfer a month.
- **Concurrency.** GitHub Free runs at most 20 jobs at a time across the account; the rest wait in the queue.

**If a repo goes private again,** its workflows draw on GitHub Free's included Actions usage, **$12 a month** for the
whole account (until 28 October 2026 it was counted as 2,000 minutes; $12 buys the same 2,000 minutes of Linux x64, or
about 2,400 of arm64). GitHub rounds each job up to a whole minute, and a private repo's runners have 2 vCPUs and 8 GB
(arm64 included: private repos have been able to use those since 29 January 2026). When the included usage runs out
and there's no payment method on the account, Actions stops in the private repos until the next billing cycle: no CI,
no deploys, no re-run rollbacks. The host rollback (`deploy.sh`) still works. With a payment method, usage beyond the
$12 is billed (list prices per minute since 1 January 2026: $0.006 for Linux x64, $0.005 for Linux arm64). To cap that,
create a budget for Actions under **Settings → Billing & Licensing → Budgets and alerts** with **Stop usage when budget
limit is reached** ticked; a budget without it only sends alerts. On the same page, switch on **Receive alerts when my
included usage reaches 90% and 100%** (it's opt-in). Usage is under **Settings → Billing & Licensing → Usage**,
filtered to Actions.

**Where the run time goes** (job times measured on GitHub, October to December 2026; a private repo would bill each
job rounded up to a whole minute):

| Workflow | When it runs | Run time | Billed minutes if private |
|---|---|---|---|
| App and kit `ci.yml` | Pull requests and manual runs only; skips docs-only changes; cancels superseded runs | under 2 min (nextshop-mobile: 3–4.5 min) | 1–2 per run (mobile: 3–5) |
| `deploy-app.yml` (via each app's `deploy.yml`) | Every push to `main` of a repo with `DEPLOY_ENABLED=true` | Build-only runs (2026-10-20): about 1 min for auth-service, 2–2.5 min per zone. Deploys to the VM (2026-11-19), which also ship the image, deploy it on the host and smoke-test the public URL: about 2 min for auth-service, 1–5.5 min per zone. | 2–7 per deploy (a plan job and a deploy job) |
| Kit `release.yml` | `v*` tags only | under 1.5 min | 1–2 |
| nextshop-infra `ci.yml` | Pull requests and manual runs | about 1–1.5 min | 1–2 |
| `sync-host.yml`, `stack-deploy.yml` | Manual, and pushes to `deploy/**` (sync) | a few seconds: with no AWS stack, sync-host only prints a notice, and stack-deploy hasn't run | 1 per run |
| `smoke.yml` | Daily at 02:17 UTC, and by hand | about 10 s | 1 per run, so about 30 a month |
| Dependabot | Monthly, grouped, so a few PRs a month (each runs CI) | a few CI runs | a few CI runs |

Twenty deploys, a dozen PRs and the daily smoke test would bill roughly 100–250 minutes a month if the repos went
private: about $0.60–$1.50 of the $12.

**If they did, and the included usage ran short:**

- Batch changes: every push to `main` is a full image build and deploy.
- Keep catalog-service and order-service deploys off until Phase 2 (they are by default).
- Make `smoke.yml`'s schedule weekly instead of daily.
- Don't keep re-running a flaky run; fix the cause. A re-run of the failed job still costs a whole run of that job.
- As a last resort, add a payment method with a small Actions budget (**Stop usage** ticked), or make the repos public
  again.
