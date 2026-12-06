# deploy/vps/: NextShop on a single VM

Runs the same Docker Compose stack as the AWS host ([deploy/README.md](../README.md)) on one Linux VM with its own
public IP address: no CloudFront, no AWS account. It's the interim home while the AWS account waits for CloudFront
verification, and it fits any Ubuntu 24.04 VM (amd64 or arm64). Today it's an Oracle Cloud VM in Hyderabad:

| | |
|---|---|
| Site | **https://140-245-254-0.sslip.io** (`http://140.245.254.0` redirects there) |
| VM | `140.245.254.0`, Ubuntu 24.04, `VM.Standard.E5.Flex` (x86_64, 1 OCPU, 12 GB) |
| Admin SSH | `ssh -i ~/.ssh/nextshop_oracle ubuntu@140.245.254.0` |

`sslip.io` is a free DNS name that resolves `140-245-254-0.sslip.io` to `140.245.254.0`, so Caddy can get a real
Let's Encrypt certificate (sign-in cookies need HTTPS). The E5 shape isn't in Oracle's Always Free tier: it runs on the
trial credits, and Oracle stops it when the trial ends unless the account is upgraded.

## How it differs from the AWS host

`/etc/nextshop/host.env` holds `NEXTSHOP_PLATFORM=vps`, and the host scripts in `bin/` switch on it (`bin/lib.sh`):

| | AWS host | VPS |
|---|---|---|
| TLS | CloudFront; Caddy on :80 checks `X-Origin-Verify` | Caddy on :80/:443 with an automatic certificate (`compose.vps.yml`, `Caddyfile.vps`) |
| Secrets | SSM `/nextshop/prod/*` | `/etc/nextshop/secrets.env` (root, 0600), written by `secrets.sh` |
| Images | pushed to ECR, pulled by `deploy.sh` | built by CI, streamed over SSH into `bin/load-image.sh`, never pulled |
| Deploy trigger | SSM `nextshop-deploy` | SSH as `nextshop-ci`, whose key can only run `nextshop-ci` (load or deploy) |
| Host files | `sync-host` workflow (S3 + SSM) | `push.sh` from your PC |
| Backups | S3, 30 days | `/srv/nextshop/backups/`, 14 days, on the same disk |
| Email | SES | none: auth-service logs each email (`MAIL_TRANSPORT=console`), so password resets work only by reading the link from `docker logs nextshop-auth-service-1` |
| `/srv/nextshop` | separate EBS volume | a directory on the boot disk |

## Files

| File | What it does |
|---|---|
| `bootstrap.sh` | One-time host setup, safe to repeat: Docker Engine + Compose plugin + skopeo, opens 80/443 in the host firewall (OCI's Ubuntu images reject everything but SSH), the `/srv/nextshop` layout, `host.env`, the 02:00 IST backup cron, and the `nextshop-ci` user (forced command + sudoers for `load-image.sh` and `deploy.sh` only) |
| `nextshop-ci` | The deploy key's forced command: `load <app> <tag>` or `deploy <app> <tag>`, nothing else |
| `secrets.sh` | Writes `/etc/nextshop/secrets.env`: generates the Better Auth secret and the database passwords on the host (never shown), sets `public-url` and `customer-allowlist` from its flags, keeps existing values |
| `push.sh` | From your PC: brings `/opt/nextshop/` in line with `deploy/` (root-owned; rsync in place, because running containers bind-mount folders from it), optionally runs `bootstrap.sh` and `secrets.sh`, then `bin/sync.sh` |

## Set up a VM (what was done for the Oracle VM)

1. **VM.** Ubuntu 24.04, a public IPv4 address, ingress 80/tcp and 443/tcp open in the cloud firewall (OCI: the
   subnet's security list), and your SSH public key for the default user (`ubuntu`).
2. **Keys** on your PC: the admin key (`~/.ssh/nextshop_oracle`, given to the VM at creation) and the deploy key for
   CI (`ssh-keygen -t ed25519 -N "" -C nextshop-ci@github-actions -f ~/.ssh/nextshop_ci`).
3. **Bootstrap, secrets and the first sync** (Git Bash, workspace root):

   ```sh
   export NEXTSHOP_VPS=ubuntu@140.245.254.0
   deploy/vps/push.sh --bootstrap --ci-key ~/.ssh/nextshop_ci.pub \
     --public-url https://140-245-254-0.sslip.io --allowlist you@example.com
   ```

   It ends with the host report; Caddy gets its certificate within a minute
   (`ssh ... 'sudo docker logs nextshop-caddy-1 2>&1 | grep "certificate obtained"'`).
4. **CI.** In `.github/workflows/deploy-app.yml` set `VPS_HOST`, `VPS_HOST_KEY` (`ssh-keyscan -t ed25519 <ip>`),
   `VPS_PLATFORM` (`linux/amd64` for x86 VMs, `linux/arm64` for Ampere) and `VPS_PUBLIC_URL`. Give each deployable app
   repo the deploy key and pass secrets to the reusable workflow:

   ```sh
   for repo in auth-service storefront checkout account admin; do
     gh secret set VPS_SSH_KEY -R "dmitra088/nextshop-$repo" < ~/.ssh/nextshop_ci
   done
   ```

   and `secrets: inherit` under the `uses:` line of each repo's `.github/workflows/deploy.yml`.

   Deploys to the VM run only from `main` (`deploy-app.yml` checks the caller's ref, as the AWS deploy role does).
   The key itself is a plain repository secret, so any workflow on any branch of the five repos could read it. (The
   repos are public, so GitHub Free offers environment secrets, which can be limited to `main`; none is set up.)
   That's fine while you're the only collaborator, and the key can only load and deploy app images. If you ever add
   collaborators, rotate it: a new key pair, `push.sh --bootstrap --ci-key <new.pub>`, and `gh secret set` again.
5. **Deploy** auth-service first, then the zones: push to their `main`, or
   `gh workflow run deploy.yml -R dmitra088/nextshop-<repo> --ref main`. Each run builds the image natively for the
   VM, streams it in, deploys it with `bin/deploy.sh` (healthcheck, rollback) and checks the health path through the
   public URL.
6. **Admin:** `ssh -t -i ~/.ssh/nextshop_oracle ubuntu@140.245.254.0`, then
   `sudo docker compose -p nextshop --project-directory /opt/nextshop -f /opt/nextshop/compose.yml -f /opt/nextshop/compose.vps.yml --env-file /srv/nextshop/images.env exec -it auth-service node dist/scripts/create-admin.js --email you@example.com --name "Your Name"`
   (it asks for the password twice).

## Day to day

- **App code:** push to an app repo's `main`; it deploys itself, as on AWS.
- **`deploy/` changes:** `deploy/vps/push.sh` (the `sync-host` workflow only knows the AWS host).
- **A secret or setting:** edit `/etc/nextshop/secrets.env` on the VM (or re-run `secrets.sh` with flags), run
  `push.sh`, then redeploy the app that uses it. Adding sign-ups: `--allowlist a@example.com,b@example.com`.
- **Report:** `ssh ... 'sudo bash /opt/nextshop/bin/report.sh'`.
- **Backups:** nightly into `/srv/nextshop/backups/` (root-only). They live on the VM's own disk, so copy one off now
  and then: `ssh -i ~/.ssh/nextshop_oracle ubuntu@140.245.254.0 'sudo cat /srv/nextshop/backups/<date>.sql.gz' >
  <date>.sql.gz`. `sudo /opt/nextshop/bin/restore.sh` lists them and restores one (`latest`, a date, or a path).

## Moving to AWS later

1. Finish [docs/deploy.md](../../docs/deploy.md) (stack, secrets, workflow constants, sync-host).
2. Empty `VPS_HOST` in `deploy-app.yml` (the AWS constants then take over), and redeploy the five apps.
3. Move the data, or start fresh: run `sudo /opt/nextshop/bin/backup.sh` on the VM, copy the dump off it (above),
   upload it to the stack's bucket as `backups/<date>.sql.gz`, and run `sudo /opt/nextshop/bin/restore.sh <date>` on
   the AWS host. Everyone signs in again on the new domain.
4. Delete the VM, the `VPS_SSH_KEY` secrets and `~/.ssh/nextshop_ci`.
