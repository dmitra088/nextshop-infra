# deploy/: the production host

Everything that runs on the single EC2 host (t4g.small, Amazon Linux 2023) behind CloudFront. The `sync-host`
workflow uploads this folder to `s3://<bucket>/deploy/`, and the `nextshop-sync` SSM document mirrors it to
`/opt/nextshop/`.

| File | What it does |
|---|---|
| `compose.yml` | Caddy, Postgres 17, auth-service, the four zones, and the `phase2` catalog/order services, with memory caps, `local` log rotation and Node healthchecks |
| `Caddyfile` | Rejects requests without CloudFront's `X-Origin-Verify` secret (403), then routes by path like `dev/Caddyfile` |
| `bin/sync.sh` | Mirrors S3 to `/opt/nextshop`, renders env files, starts Postgres, runs `postgres/ensure.sh`, starts Caddy. Never touches image tags |
| `bin/deploy.sh <app> <tag>` | Pulls `nextshop/<app>:<tag>` from ECR, records the tag in `images.env`, recreates that container, waits for healthy, rolls back on failure |
| `bin/render-env.sh` | SSM `/nextshop/prod/*` to `/srv/nextshop/env/<container>.env` (0600), each holding only what that container needs |
| `bin/backup.sh`, `bin/restore.sh` | Nightly `pg_dumpall` to `s3://<bucket>/backups/<date>.sql.gz` (cron); restore over the live cluster |
| `bin/lib.sh` | Shared helpers: paths, the host lock, the `compose` wrapper |
| `postgres/ensure.sh` | Idempotent: creates the app roles and databases (each owned by its role) and syncs their passwords |
| `postgres/initdb/01-init.sh` | Runs `ensure.sh` the first time Postgres starts on an empty data directory |

## Host layout

| Path | Contents |
|---|---|
| `/opt/nextshop/` | This folder (replaced on every sync) |
| `/srv/nextshop/` | The 10 GB data volume: `pgdata/`, `caddy/`, `env/`, `images.env`, `.deploy.lock` |
| `/etc/nextshop/host.env` | `AWS_REGION`, `NEXTSHOP_BUCKET` (written by the instance user-data) |
| `/etc/cron.d/nextshop-backup` | The nightly backup at 20:30 UTC (02:00 IST) |

`deploy.sh`, `sync.sh`, `backup.sh` and `restore.sh` share one `flock` on `/srv/nextshop/.deploy.lock`, so they never
overlap. They refuse to run if `/srv/nextshop` isn't mounted.

## By hand (Session Manager, then `sudo -i`)

```sh
alias dc='docker compose -p nextshop --project-directory /opt/nextshop -f /opt/nextshop/compose.yml --env-file /srv/nextshop/images.env'
dc ps                                   # what's running, and health
dc logs --tail 100 auth-service
/opt/nextshop/bin/deploy.sh storefront sha-<previous>    # roll back to an earlier image (ECR keeps the last 5)
dc exec -it auth-service node dist/scripts/create-admin.js   # seed an admin (prompts for the password)
/opt/nextshop/bin/restore.sh            # list backups; then: restore.sh latest | <YYYY-MM-DD>
```

**Changing a secret:** update it in SSM (`aws/cloudshell-secrets.sh --overwrite`) and run the `sync-host` workflow.
Caddy and Postgres pick it up then. An app gets its new env file the next time it's deployed, or straight away with
`deploy.sh <app> <its current tag>`: compose recreates the container because its env file changed.
