# deploy/: the production host

> This page describes the AWS host, which doesn't exist yet. The live demo runs these same files on an Oracle Cloud
> VM: compose adds `compose.vps.yml` there, Caddy uses `Caddyfile.vps`, host files arrive with `vps/push.sh` instead
> of sync-host, and you reach it over SSH, not Session Manager ([vps/README.md](vps/README.md)).

Everything that runs on the single EC2 host (t4g.small, Amazon Linux 2023) behind CloudFront. The `sync-host`
workflow uploads this folder to `s3://<bucket>/deploy/`, and the `nextshop-sync` SSM document mirrors it to
`/opt/nextshop/`. The stack's user-data runs only at first boot (Docker, Compose, cron, swap, the data volume), so host
settings that may change live here and reach the host with the next sync.

| File | What it does |
|---|---|
| `compose.yml` | Caddy, Postgres 17, auth-service, the four zones, and the `phase2` catalog/order services, with memory caps, `local` log rotation and Node healthchecks. The network has a fixed subnet, `172.30.0.0/24` (automatic addresses come from `172.30.0.128/25`), and auth-service a fixed address, `172.30.0.10`, which must match `AUTH_SERVICE_IP` in `bin/imds-guard.sh`. Caddy and Postgres drop `NET_RAW` (the node apps drop every capability), so no container can forge that address. The network settings apply when Docker creates the network, on a new host's first sync; changing them on a running host means `dc down` (never `-v`), sync-host, then redeploying each app. Zones keep idle connections for 130 s (`KEEP_ALIVE_TIMEOUT`), longer than Caddy reuses them, so a form POST can't hit a connection the zone already closed (a 502) |
| `Caddyfile` | Rejects requests without CloudFront's `X-Origin-Verify` secret (403), then routes by path like `dev/Caddyfile` |
| `bin/sync.sh` | Checks that the first-boot setup finished (the marker `/var/lib/nextshop/bootstrap-complete`; if it's missing, prints the end of the setup's log and stops), mirrors S3 to `/opt/nextshop`, installs the `systemd/` files and applies the IMDS guard, renders env files, starts Postgres, runs `postgres/ensure.sh`, starts Caddy, and prints the host report. Never touches image tags |
| `bin/deploy.sh <app> <tag>` | Pulls `nextshop/<app>:<tag>` from ECR, records the tag in `images.env`, recreates that container, waits for healthy, rolls back on failure |
| `bin/render-env.sh` | SSM `/nextshop/prod/*` to `/srv/nextshop/env/<container>.env` (0600), each holding only what that container needs. Stops the sync if a required parameter is missing (`mail-from` included), or if only one of `google-client-id` and `google-client-secret` is set |
| `bin/imds-guard.sh` | Lets only auth-service reach the instance metadata service from a container, since only it needs the instance role (for SES). An iptables chain, `NEXTSHOP-IMDS` (RETURN for `172.30.0.10`, DROP for the rest), is jumped to from `DOCKER-USER` for `169.254.169.254`. The zones, Caddy and Postgres can't get the role's credentials, which could decrypt every `/nextshop/prod` secret and read the backups; the host itself is unaffected. Idempotent: it rebuilds the chain and the jump if they're missing or changed |
| `bin/report.sh` | Prints the host's state without secrets: the first-boot result, the data volume's mount and disk use, what Docker waits for, free memory, every container (`phase2` too) with its state and image tag, memory use against the caps, restarts and OOM kills, the guard rules with IMDS probes from storefront (expect blocked) and auth-service (expect reachable), and the latest 3 backups |
| `bin/backup.sh` | Nightly (cron): `pg_dumpall` to a private temp file on the data volume, uploaded to `s3://<bucket>/backups/<date>.sql.gz` only if it ends with pg_dumpall's closing comment. An incomplete dump fails the run and uploads nothing |
| `bin/restore.sh` | Lists the backups, or restores one (`latest`, a date or a key) over the live cluster. Says so when there's no such backup, and refuses an incomplete dump before it stops anything |
| `bin/lib.sh` | Shared helpers: paths, the host lock, the `compose` wrapper, the complete-dump check |
| `systemd/nextshop-imds-guard.service` | Oneshot unit that runs `bin/imds-guard.sh` just before Docker starts (iptables rules don't survive a reboot, and Docker restarts the containers before it reports ready) |
| `systemd/docker-nextshop-data.conf` | Docker drop-in, `RequiresMountsFor=/srv/nextshop`: Docker never starts without the data volume, so after a reboot with a late mount Postgres can't initialise an empty cluster on the root disk |
| `postgres/ensure.sh` | Idempotent: creates the app roles and databases (each owned by its role) and syncs their passwords |
| `postgres/initdb/01-init.sh` | Runs `ensure.sh` the first time Postgres starts on an empty data directory |
| `compose.vps.yml`, `Caddyfile.vps`, `bin/load-image.sh`, `vps/` | Only for a single VM without AWS (`NEXTSHOP_PLATFORM=vps` in `/etc/nextshop/host.env`): Caddy terminates TLS itself, secrets come from `/etc/nextshop/secrets.env`, CI streams images in over SSH. See [vps/README.md](vps/README.md) |

## Host layout

| Path | Contents |
|---|---|
| `/opt/nextshop/` | This folder (replaced on every sync) |
| `/srv/nextshop/` | The 10 GB data volume: `pgdata/`, `caddy/`, `env/`, `images.env`, `.deploy.lock` |
| `/etc/nextshop/host.env` | `AWS_REGION`, `NEXTSHOP_BUCKET` (written by the instance user-data) |
| `/etc/cron.d/nextshop-backup` | The nightly backup at 20:30 UTC (02:00 IST); its output goes to `/var/log/nextshop-backup.log` |
| `/etc/systemd/system/nextshop-imds-guard.service` | The IMDS guard unit (installed and enabled by `sync.sh`) |
| `/etc/systemd/system/docker.service.d/10-nextshop-data.conf` | Makes Docker require the data volume (installed by `sync.sh` from `systemd/docker-nextshop-data.conf`) |
| `/var/log/nextshop-bootstrap.log` | The first-boot setup's log, kept whole (only the backup log rotates). It ends with `nextshop bootstrap complete` when the setup finished |
| `/var/lib/nextshop/bootstrap-complete` | Created by the setup's last step; `sync.sh` refuses to run without it |

`deploy.sh`, `sync.sh`, `backup.sh` and `restore.sh` share one `flock` on `/srv/nextshop/.deploy.lock`, so they never
overlap. They refuse to run if `/srv/nextshop` isn't mounted, and Docker itself doesn't start without it. Each time
Docker starts, the guard unit re-applies the IMDS rules first.

## By hand (Session Manager, then `sudo -i`)

```sh
alias dc='docker compose -p nextshop --project-directory /opt/nextshop -f /opt/nextshop/compose.yml --env-file /srv/nextshop/images.env'
dc ps                                   # what's running, and health
dc logs --tail 100 auth-service
bash /opt/nextshop/bin/report.sh        # the host report
grep _TAG /srv/nextshop/images.env      # the deployed tags
docker image ls | grep nextshop/storefront   # storefront's current and previous images (the host keeps both)
/opt/nextshop/bin/deploy.sh storefront sha-<full 40-character commit SHA>   # roll back to an earlier image (ECR keeps the last 5)
dc exec -it auth-service node dist/scripts/create-admin.js --email you@example.com --name "Your Name"   # seed an admin (prompts for the password)
/opt/nextshop/bin/restore.sh            # list backups; then: restore.sh latest | <YYYY-MM-DD>
```

The `sync-host` run prints the same report at its end, so the host can be checked without Session Manager.

**If sync-host stops at the first-boot check:** the instance user-data failed partway (its log is
`/var/log/nextshop-bootstrap.log`). Fix the cause, re-run it with `sudo bash /var/lib/cloud/instance/scripts/part-001`
(safe to repeat), then run sync-host again.

**Changing a secret:** update it in SSM (`aws/cloudshell-secrets.sh --overwrite`) and run the `sync-host` workflow.
Caddy and Postgres pick it up then. An app gets its new env file the next time it's deployed, or straight away with
`deploy.sh <app> <its current tag>` (the full `sha-…` tag in `images.env`): compose recreates the container because
its env file changed. `mail-from` isn't one of the script's secrets: the stack creates it from its `MailFromAddress`
parameter, so it changes with a console stack update ([aws/README.md](../aws/README.md#change-it-later)), followed by
the same sync and auth-service redeploy.
