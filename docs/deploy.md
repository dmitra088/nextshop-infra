# Deploy to AWS

First-time setup of the production environment, then day-to-day deploys, rollbacks and a custom domain. Everything
lives in one CloudFormation stack, **`nextshop`** (`aws/stack.yaml`), in **ap-south-1 (Mumbai)**. You create it once
from the console; after that GitHub Actions updates it. No AWS CLI is needed on your PC: the few CLI steps run in
**CloudShell**, in the browser.

Before you start:

- The GitHub side is done ([bootstrap.md](bootstrap.md)): ten repos, published kits, green CI.
- The Google OAuth client exists ([google-oauth.md](google-oauth.md)).
- The AWS account has **MFA on the root user**, and you work as an admin user (IAM Identity Center or IAM), not as
  root.
- You know the sender address for reset emails and the 4–5 tester emails.

```
 1. CloudShell: look up the prefix list and the AMI,            7. DEPLOY_ENABLED on the 5 deployable repos
    generate the origin secret                                  8. First deploys: auth-service, storefront,
 2. Console: create the stack from aws/stack.yaml                  checkout, account, admin
 3. CloudShell: run aws/cloudshell-secrets.sh                   9. Google: add the CloudFront URLs
 4. Confirm the SES emails; check the budget                   10. Seed the admin (Session Manager)
 5. Paste the stack outputs into the workflows                 11. Verify
 6. Run sync-host
```

## 1. Look up the prefix list and the AMI, generate the origin secret (CloudShell)

Open **CloudShell** (the `>_` icon in the console's top bar) with the region set to **Asia Pacific (Mumbai)
ap-south-1**.

```sh
# CloudFront's origin-facing address ranges: the security group admits port 80 only from these.
aws ec2 describe-managed-prefix-lists --region ap-south-1 \
  --filters Name=prefix-list-name,Values=com.amazonaws.global.cloudfront.origin-facing \
  --query 'PrefixLists[0].PrefixListId' --output text

# The current Amazon Linux 2023 arm64 AMI. The stack pins it, so routine updates never replace the instance.
aws ssm get-parameter --region ap-south-1 \
  --name /aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-arm64 \
  --query 'Parameter.Value' --output text

# The secret CloudFront sends to the instance as X-Origin-Verify (Caddy answers 403 without it).
openssl rand -hex 32
```

Note the three values (`pl-…`, `ami-…` and the 64-character hex string) for step 2.

## 2. Create the stack (console)

**CloudFormation → Create stack → With new resources (standard) → Upload a template file** → `aws/stack.yaml` →
**Next**. Name the stack **`nextshop`** (the stack-deploy workflow updates the stack by that name).

Parameters:

| Parameter | Value |
|---|---|
| `InstanceType` | `t4g.small` (the default; arm64, 2 GiB, free until 2026-12-31). The images are built for arm64; `t3.small` would need an x86_64 AMI and amd64 images. |
| `AmiId` | the `ami-…` from step 1 |
| `AvailabilityZone` | leave empty (the region's first AZ) |
| `CloudFrontPrefixListId` | the `pl-…` from step 1 |
| `OriginVerifySecret` | the hex string from step 1. The console hides it; the stack also stores it as `/nextshop/prod/origin-verify` for Caddy. |
| `MailFromAddress` | the plain sender address, e.g. `you@example.com`. SES emails it a verification link. |
| `AlertEmail` | where budget alerts go |
| `MonthlyBudgetUsd` | `25` (the default; USD, excluding credits) |
| `GitHubOwner`, `GitHubOwnerId` | `dmitra088` and `44958223` (the defaults). The OIDC trust uses GitHub's immutable `owner@id` subject format. |
| `ExistingGitHubOidcProviderArn` | leave empty to create the GitHub OIDC provider. If **IAM → Identity providers** already lists `token.actions.githubusercontent.com` (an account can have only one), paste its ARN. |

**Next** → leave the stack options as they are → **Next** → tick **"I acknowledge that AWS CloudFormation might create
IAM resources with custom names"** → **Submit**.

Creation takes about 15 minutes; the CloudFront distribution is the slow part. When the status is
`CREATE_COMPLETE`, open the **Outputs** tab and keep it handy: `PublicUrl`, `CloudFrontDomain`, `InstanceId`,
`ElasticIp`, `EcrRegistry`, `BucketName`, `DeployRoleArn`, `InfraRoleArn` and `CfnExecutionRoleArn`.

What it creates:

- a VPC with one public subnet (no NAT) and a security group admitting port 80 only from CloudFront (no SSH);
- the `nextshop` instance with an Elastic IP, a 20 GB root volume and a separate, encrypted 10 GB data volume
  (`nextshop-data`, snapshotted if the stack deletes or replaces it). Its first boot installs Docker, a pinned Compose
  plugin and cron, adds 2 GB of swap, mounts the data volume at `/srv/nextshop` and schedules the nightly backup for
  02:00 IST (log: `/var/log/nextshop-bootstrap.log`);
- the CloudFront distribution;
- ECR repositories `nextshop/<app>` that keep the last 5 images;
- the backup and deploy bucket (versioned; backups expire after 30 days; kept if the stack is deleted);
- the SSM parameters `public-url`, `origin-verify`, `bucket` and `instance-id` under `/nextshop/prod/`;
- the Run Command documents `nextshop-deploy` (one app, one `sha-…` tag) and `nextshop-sync`;
- IAM: the instance role, the GitHub OIDC roles `nextshop-deploy` (app deploys) and `nextshop-infra` (stack updates and
  host syncs), and `nextshop-cfn-exec`, the role CloudFormation uses for those updates;
- the SES sender identity and the `nextshop-monthly` budget.

## 3. Create the secrets (CloudShell)

The secrets go into **SSM Parameter Store** as SecureStrings under `/nextshop/prod/`, written by a script you run in
CloudShell. They never pass through the template, so they never appear in stack parameters, events or outputs.

1. In CloudShell, **Actions → Upload file** and pick `aws/cloudshell-secrets.sh` from this repo. Run it as a file, not
   pasted (pasted lines would be swallowed by its prompts).
2. `bash cloudshell-secrets.sh`. It shows the account and region and asks you to confirm, then:

| Parameter | How it's set |
|---|---|
| `better-auth-secret` | Generated (never shown). Don't replace it casually: that signs everyone out ([runbooks.md](runbooks.md#rotate-better_auth_secret)). |
| `postgres-password`, `auth-db-password`, `catalog-db-password`, `order-db-password` | Generated (never shown). |
| `google-client-id`, `google-client-secret` | Asked; the secret is typed hidden. Blank leaves Google sign-in off ("not configured"). |
| `customer-allowlist` | Asked: the testers' emails, comma-separated. Required: the script re-asks on a blank answer, and auth-service won't start without it. |
| `mail-from` | Asked: the same address as `MailFromAddress`, the SES identity the stack created. |

Re-running the script keeps existing values. `bash cloudshell-secrets.sh --overwrite` offers to replace them one by one.
No value ever goes on a command line. The full list, with the stack's own parameters, is in
[env-matrix.md](env-matrix.md#production-ssm-parameters-nextshopprod).

## 4. Confirm the SES emails, check the budget

- **SES sender.** AWS emails the `MailFromAddress` a verification link. Click it. Until you do, auth-service can't send
  mail.
- **SES testers.** New SES accounts are in the **sandbox**: they can send only to verified addresses. Each tester who
  should get password-reset emails must be verified too: **SES → Identities → Create identity → Email address** (or
  `aws sesv2 create-email-identity --email-identity tester@example.com` in CloudShell), and each tester clicks their
  link. Leaving the sandbox needs a support request and isn't necessary for 4–5 people.
- **Budget.** The stack sends budget alerts straight to `AlertEmail`; there's no SNS subscription to confirm. Check that
  **Billing → Budgets** lists `nextshop-monthly`, confirm anything AWS emails you about it, and make sure mail from AWS
  doesn't land in spam.

## 5. Put the stack outputs into the workflows

The workflows in nextshop-infra keep their non-secret AWS constants in the `env:` block at the top of each file. Each
output's description in the console names the constant it fills. Until the role ARNs are set, the AWS steps skip
themselves with a notice.

| File | Constant | Value |
|---|---|---|
| `.github/workflows/deploy-app.yml` (the reusable deploy every app calls) | `AWS_REGION` | `ap-south-1` |
| | `AWS_ACCOUNT_ID` | the 12-digit account ID (top-right account menu) |
| | `DEPLOY_ROLE_ARN` | output `DeployRoleArn` |
| | `ECR_REGISTRY` | output `EcrRegistry`, or leave empty: it's taken from the ECR login |
| | `INSTANCE_ID` | output `InstanceId`, or leave empty: it's read from SSM `/nextshop/prod/instance-id` |
| | `PUBLIC_URL` | output `PublicUrl`, or leave empty: it's read from SSM `/nextshop/prod/public-url` |
| `.github/workflows/sync-host.yml` | `AWS_REGION` | `ap-south-1` |
| | `INFRA_ROLE_ARN` | output `InfraRoleArn` |
| | `BUCKET`, `INSTANCE_ID` | outputs `BucketName`, `InstanceId`, or leave empty: read from SSM |
| `.github/workflows/stack-deploy.yml` | `AWS_REGION` | `ap-south-1` |
| | `INFRA_ROLE_ARN` | output `InfraRoleArn` |
| | `CFN_EXEC_ROLE_ARN` | output `CfnExecutionRoleArn` |
| | `BUCKET` | output `BucketName`, or leave empty: read from SSM |
| `.github/workflows/smoke.yml` | `PUBLIC_URL` | output `PublicUrl` |

While `DEPLOY_ROLE_ARN` is empty, a deploy run only builds the image (no push, no deploy), which keeps the Dockerfiles
tested before AWS exists.

Commit to `main`:

```sh
git add .github/workflows
git commit -m "ci: point the workflows at the nextshop stack"
git push
```

Every app's `deploy.yml` calls `deploy-app.yml@main`, so the values apply to all of them at once. They aren't secrets:
the `nextshop-deploy` role only trusts tokens from a `dmitra088/nextshop-*` repo's `main` branch whose job runs this
exact workflow file from nextshop-infra's `main`.

## 6. Run sync-host

**nextshop-infra → Actions → sync-host → Run workflow.** It uploads `deploy/` to `s3://<bucket>/deploy/` and sends the
`nextshop-sync` document to the instance. On the host, `bin/sync.sh` then:

1. mirrors the folder to `/opt/nextshop/`;
2. renders `/srv/nextshop/env/<app>.env` from SSM (`render-env.sh`; it stops if a required parameter is missing);
3. starts Postgres, which creates the app roles and databases on its first start, and runs `postgres/ensure.sh`;
4. starts Caddy.

The run prints the host's output and ends with `sync complete`. It's safe to run any time, and it never changes image
tags. It also runs on every push to `main` that touches `deploy/**`.

## 7. Turn on deploys

```sh
node scripts/set-repo-vars.mjs --dry-run
node scripts/set-repo-vars.mjs
```

This sets the repo variable `DEPLOY_ENABLED=true` on storefront, checkout, account, admin and auth-service. From now on
every push to their `main` deploys. catalog-service and order-service stay off until Phase 2 (`--phase2`).

## 8. First deploys, in order

auth-service first: every zone checks sessions against it. Then the default zone, then the rest.

```sh
# Git Bash
for repo in auth-service storefront checkout account admin; do
  gh workflow run deploy.yml -R "dmitra088/nextshop-$repo" --ref main
  sleep 10
  id=$(gh run list -R "dmitra088/nextshop-$repo" --workflow deploy.yml --limit 1 --json databaseId --jq '.[0].databaseId')
  gh run watch "$id" -R "dmitra088/nextshop-$repo" --exit-status || break
done
```

(Or **Actions → deploy → Run workflow** in each repo, one after another.) Each run builds an arm64 image on an
`ubuntu-24.04-arm` runner, pushes `nextshop/<app>:sha-<commit>` to ECR, has SSM run `deploy.sh` on the instance, waits
for it (up to 15 minutes, printing the host's output), and finally fetches the app's health path through CloudFront
until it reports the new commit SHA. auth-service's `/api/auth/ok` carries no SHA, so for it a 200 is enough. A deploy
takes about 5–10 minutes; the first one is slower because nothing is cached yet. Deploys of the same app queue rather
than cancel each other.

If a container doesn't turn healthy, `deploy.sh` puts the previous tag back (on a first deploy it removes the
container) and the run fails with the container's last log lines.

## 9. Add the production URLs to Google

In Google Auth Platform ([google-oauth.md](google-oauth.md#4-add-production-after-the-stack-exists)):

- **Branding → Authorized domains:** `dXXXX.cloudfront.net` (first, or the client won't accept the URIs)
- **Client → JavaScript origins:** `https://dXXXX.cloudfront.net`
- **Client → Redirect URIs:** `https://dXXXX.cloudfront.net/api/auth/callback/google`

## 10. Seed the admin (Session Manager)

**EC2 → Instances → nextshop → Connect → Session Manager → Connect**, then:

```sh
sudo -i
cd /opt/nextshop
docker compose --env-file /srv/nextshop/images.env exec -it auth-service \
  node dist/scripts/create-admin.js --email you@example.com --name "Your Name"
```

It asks for the password twice, hidden (12+ characters). `--env-file` supplies the registry and image tags compose
needs on this host. More in [runbooks.md](runbooks.md#add-an-admin).

## 11. Verify

```sh
curl -s https://dXXXX.cloudfront.net/healthz                    # {"ok":true,"service":"storefront","sha":"…"}
curl -s https://dXXXX.cloudfront.net/checkout-static/healthz
curl -s https://dXXXX.cloudfront.net/account-static/healthz
curl -s https://dXXXX.cloudfront.net/admin-static/healthz
curl -s https://dXXXX.cloudfront.net/api/auth/ok                # {"ok":true}
curl -s -o /dev/null -w '%{http_code} %{redirect_url}\n' https://dXXXX.cloudfront.net/account   # 307 …/login?next=%2Faccount
```

**nextshop-infra → Actions → smoke → Run workflow** checks `/`, `/cart`, `/account` (307 to `/login`), `/admin/login`
and `/api/auth/ok` the same way; it also runs daily at 02:17 UTC.

Then by hand: register or sign in with email, sign in with Google, reset a password (the email arrives from SES), sign
in at `/admin/login` as the admin, and check that a customer at `/admin` sees "This account doesn't have admin
access". On the host, `docker stats --no-stream` should show every container under its cap, and a backup should appear
in the bucket the morning after (`sudo /opt/nextshop/bin/restore.sh` lists them).

The Playwright contract suite can run against production too (zone-port checks skip themselves):
`E2E_BASE_URL=https://dXXXX.cloudfront.net npm run e2e -- --project=desktop`.

## Day to day

| Change | How it ships |
|---|---|
| App code (a zone or a service) | Push to `main` → `deploy.yml` → that one app is rebuilt and redeployed |
| A kit | Release it, then bump the consumers ([runbooks.md](runbooks.md#release-a-kit-and-roll-it-out)); each consumer's push deploys it |
| `deploy/` (compose, Caddyfile, host scripts) | Push to nextshop-infra `main` → `sync-host` runs → the host syncs. Changed app settings apply when that app is next recreated (redeploy it). |
| `aws/stack.yaml` | Push it, then **nextshop-infra → Actions → stack-deploy → Run workflow**. It creates a change set, prints it (also in the run summary) and executes it. Clicking **Run** is the approval (GitHub Free has no environment reviewers), so check the change set for `Replacement: True` rows. Parameters keep their current values, so a parameter you add to the template needs a `Default`. |
| A secret or setting in SSM | Change the parameter, run `sync-host`, recreate the app ([runbooks.md](runbooks.md)) |

**Patching the OS.** The AMI is pinned, so the instance isn't replaced by stack updates. Patch in place from Session
Manager in a quiet hour: `sudo dnf upgrade --releasever=latest -y`, then `sudo reboot`. Docker and the containers come
back on their own (`restart: unless-stopped`). Changing `AmiId` instead replaces the instance; the data volume survives,
but treat it as a planned outage.

## Rollback

- **Re-run an older deploy.** In the app's repo, open an earlier green run of **deploy** and choose **Re-run all
  jobs**. It rebuilds that commit and deploys `sha-<that commit>`.
- **Or redeploy an older tag on the host**, which skips the build (the image must still be in ECR, which keeps the last
  5 per app; the host also keeps the previous image locally):

  ```sh
  sudo /opt/nextshop/bin/deploy.sh storefront sha-1a2b3c4
  ```

Either way, the next push to `main` deploys forward again, so revert the bad commit too. Details:
[runbooks.md](runbooks.md#redeploy-or-roll-back-an-app).

## Custom domain later

CloudFront's free domain is fine for a handful of users. To use your own, say `shop.example.com`:

1. **Certificate:** in **ACM, region us-east-1** (CloudFront only uses certificates from there), request a public
   certificate for `shop.example.com` with DNS validation, and add the validation CNAME at your DNS provider.
2. **Distribution:** add `shop.example.com` as an alternate domain name (alias) and attach the certificate. Make the
   change in `aws/stack.yaml` and ship it with stack-deploy, so the template stays the source of truth.
3. **DNS:** point `shop.example.com` at `dXXXX.cloudfront.net` (a CNAME, or a Route 53 alias record).
4. **PUBLIC_URL:** `/nextshop/prod/public-url` must become `https://shop.example.com`. The stack owns that parameter
   (it's built from the distribution's domain), so change it in the template too, then run sync-host and redeploy every
   app: Better Auth's base URL and the Server Actions origin come from it.
5. **Google:** add the new authorized domain, origin and redirect URI
   (`https://shop.example.com/api/auth/callback/google`) to the client ([google-oauth.md](google-oauth.md)).
6. **Workflows:** update `PUBLIC_URL` in `smoke.yml`, and in `deploy-app.yml` if you set it there (empty means it's
   read from SSM).

Cookies belong to a host name, so everyone signs in again on the new domain. Keep the old CloudFront name working
until the switch is done.
