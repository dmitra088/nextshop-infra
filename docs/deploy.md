# Deploy to AWS

> While the AWS account waits for CloudFront verification, the site runs on a single Oracle Cloud VM instead:
> [deploy/vps/README.md](../deploy/vps/README.md). It ends with how to move to AWS. Until then `VPS_HOST` stays set in
> `deploy-app.yml`, and it wins over every AWS setting: any deploy run, the ones in steps 0 and 8 included, goes to the
> VM. Step 7 empties it. While `DEPLOY_ENABLED` is `false` on the five repos (it has been since 2026-11-20), pushes to
> their `main` don't deploy, and the VM keeps its builds of 2026-11-19.

First-time setup of the production environment, then day-to-day deploys, rollbacks and a custom domain. Everything
lives in one CloudFormation stack, **`nextshop`** (`aws/stack.yaml`), in **ap-south-1 (Mumbai)**. You create it once
from the console; after that GitHub Actions updates it. No AWS CLI is needed on your PC: the few CLI steps run in
**CloudShell**, in the browser.

Before you start:

- The GitHub side is done ([bootstrap.md](bootstrap.md)): eleven repos, published kits, green CI.
- The Google OAuth client exists ([google-oauth.md](google-oauth.md)). Keep its client ID and secret at hand for step 3.
- The AWS account is a **classic** one: the console's top bar has a **Region selector**. Accounts opened through AWS's
  newer sign-up ("Sign up for AWS (new)", where the console is organised in projects) are pinned to one Region by an
  AWS-managed service control policy and can't use ap-south-1. This runbook doesn't cover them.
- The root user has **MFA**, and you work as an **IAM user** with console access, MFA and the `AdministratorAccess`
  policy, not as root.
- **Don't enable IAM Identity Center, AWS Organizations or Control Tower** while the account is on the Free plan.
  Creating an organization (Identity Center's usual setup does) upgrades the account to the paid plan and ends the Free
  Tier credits at once ([aws-cost.md](aws-cost.md#avoid-these-silent-costs)).
- **IAM access to Billing is on.** Once, signed in as root: account menu (top right) → **Account** → **IAM user and
  role access to Billing information** → **Edit** → tick **Activate IAM Access** → **Update**. Without it the IAM user
  gets "access denied" on the Billing pages, Budgets and Credits included.
- You know the sender address for reset emails and the 4–5 tester emails, all in lowercase.

```
 0. Pre-flight: build the 5 images (optional, not on the VM);   7. Empty VPS_HOST if set; DEPLOY_ENABLED on the
    check the vCPU quota and CloudFront                            5 deployable repos
 1. CloudShell: look up the prefix list and the AMI,            8. First deploys: auth-service, checkout, account,
    generate the origin secret                                     admin; the storefront and smoke test wait for B7
 2. Console: create the stack from aws/stack.yaml               9. Google: add the CloudFront URLs
 3. CloudShell: run aws/cloudshell-secrets.sh                  10. Seed the admin (Session Manager)
 4. Confirm the SES and budget emails                          11. Verify, including the host report
 5. Paste the stack outputs into the workflows
 6. Run sync-host
```

## 0. Pre-flight

Two things to do before the stack exists. The first is optional; the second catches the account limits that most
often stop a new account's stack.

**Build the five images (optional, recommended, but not while the site is on the VM).** Skip this if `VPS_HOST` in
`deploy-app.yml` is set: then a deploy run builds for `VPS_PLATFORM` and deploys that app's `main` to the Oracle VM
([deploy/vps/README.md](../deploy/vps/README.md)). While `VPS_HOST` and `DEPLOY_ROLE_ARN` are both empty, a deploy run
only builds the app's arm64 image: it never pushes or deploys. Turning deploys on now proves that every Dockerfile
builds on the `ubuntu-24.04-arm` runner before AWS is involved:

```sh
# Git Bash, in the workspace root
node scripts/set-repo-vars.mjs
for repo in auth-service storefront checkout account admin; do
  gh workflow run deploy.yml -R "dmitra088/nextshop-$repo" --ref main
done
```

Each run (**Actions → Deploy** in that repo) should end green with the notice "AWS steps skipped". auth-service takes
about a minute, each zone about 2–2.5 minutes. This tests the image builds, not the containers, and it fills each app's
build cache, so the first real deploys in step 8 are faster. Leave `DEPLOY_ENABLED` on; step 7 would set it anyway.

**Check the account (CloudShell).** Open **CloudShell** (the `>_` icon in the console's top bar) with the Region set
to **Asia Pacific (Mumbai) ap-south-1**. A brand-new account can start with an EC2 vCPU quota too low for the
instance, and AWS may refuse its first CloudFront distribution until it has verified the account. Either one fails
step 2, and fixing either takes a request to AWS and some waiting, so check now:

```sh
# Running On-Demand Standard instances, in vCPUs. A t4g.small needs 2.
aws service-quotas get-service-quota --service-code ec2 --quota-code L-1216C47A --query Quota.Value --output text

# Optional: can this account create a CloudFront distribution yet? Prints the test distribution's ID if so.
aws cloudfront create-distribution --origin-domain-name example.com --query Distribution.Id --output text
```

- **A quota below 2:** in **Service Quotas → AWS services → Amazon Elastic Compute Cloud (Amazon EC2)**, open
  **Running On-Demand Standard (A, C, D, H, I, M, R, T, Z) instances** → **Request increase at account level**, ask
  for **4**, describe it as one t4g.small web host, and wait for the approval before step 2.
- **An ID (`E…`):** the account can use CloudFront. The test distribution costs nothing while idle. Later, in the
  **CloudFront** console, disable it, wait until that has finished, then delete it.
- **"Your account must be verified before you can add new CloudFront resources":** open a free **Account and
  billing** support case quoting that message, and wait for AWS to clear the account before step 2. It can take days.

## 1. Look up the prefix list and the AMI, generate the origin secret (CloudShell)

In **CloudShell** (the `>_` icon in the console's top bar), with the Region set to **Asia Pacific (Mumbai)
ap-south-1**:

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
| `InstanceType` | `t4g.small` (the default; arm64, 2 GiB; free until 2026-12-31 if AWS's t4g trial applies to the account: [aws-cost.md](aws-cost.md#the-free-plan)). The images are built for arm64; `t3.small` would need an x86_64 AMI and amd64 images. |
| `AmiId` | the `ami-…` from step 1 |
| `AvailabilityZone` | leave empty (the region's first AZ) |
| `CloudFrontPrefixListId` | the `pl-…` from step 1 |
| `OriginVerifySecret` | the hex string from step 1. The console hides it; the stack also stores it as `/nextshop/prod/origin-verify` for Caddy. |
| `MailFromAddress` | the sender address in lowercase, e.g. `you@example.com` (the template refuses capitals: the SES send permission compares the address exactly). SES emails it a verification link, and the stack stores `NextShop <you@example.com>` as `/nextshop/prod/mail-from`. Don't add the address to SES yourself: the stack creates that identity and fails if it already exists. A free mailbox works, but reset mail may land in spam (step 4); never use one whose domain rejects unauthenticated mail, such as yahoo.com or aol.com. |
| `AlertEmail` | where budget alerts go. AWS Budgets emails it a verification link (step 4). |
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
  02:00 IST (log: `/var/log/nextshop-bootstrap.log`). The stack doesn't wait for that first boot: `CREATE_COMPLETE`
  only means the instance is running, and sync-host checks the rest (step 6);
- the CloudFront distribution. It adds AWS's managed security headers to every response: HSTS for a year,
  `X-Content-Type-Options: nosniff`, `X-Frame-Options: SAMEORIGIN`, `Referrer-Policy: strict-origin-when-cross-origin`
  and `X-XSS-Protection`;
- ECR repositories `nextshop/<app>` that keep the last 5 images;
- the backup and deploy bucket (versioned; backups expire after 30 days; kept if the stack is deleted, removed if the
  first create rolls back);
- the SSM parameters `public-url`, `origin-verify`, `mail-from` (`NextShop <MailFromAddress>`), `bucket` and
  `instance-id` under `/nextshop/prod/`;
- the Run Command documents `nextshop-deploy` (one app, one `sha-…` tag) and `nextshop-sync`;
- IAM: the instance role, the GitHub OIDC roles `nextshop-deploy` (app deploys) and `nextshop-infra` (stack updates and
  host syncs), and `nextshop-cfn-exec`, the role CloudFormation uses for those updates. CloudFormation needs that role
  for every operation on the stack after the first stack-deploy, deletion included, so the role isn't deleted with the
  stack (a failed first create does remove it). Delete it by hand after the stack, and never rename it;
- the SES sender identity and a monthly cost budget (its name is generated; step 4).

### If creation fails

The stack rolls back and ends in `ROLLBACK_COMPLETE`. Open its **Events** tab and find the first `CREATE_FAILED` (the
oldest; the later ones say "Resource creation cancelled"). Its status reason names the cause. On a new account, look
first for the two limits from step 0. Both show within minutes of **Submit**: the instance is among the first
resources created, and the distribution waits only for the Elastic IP.

| First failure | What to do |
|---|---|
| `Instance`: "You have requested more vCPU capacity than your current vCPU limit…" | Request the quota as in step 0 and wait for the approval. |
| `Distribution`: "Your account must be verified before you can add new CloudFront resources" | Open a free **Account and billing** support case quoting the message, and wait until AWS has cleared the account. It can take days. |
| `MailFromIdentity`, `CfnExecutionRole` or `GitHubOidcProvider`: "…already exists" | Something from before is in the way: an SES identity made by hand, the role left by a deleted stack, or an existing GitHub provider. Delete the address under **SES → Identities**, or the role `nextshop-cfn-exec` under **IAM → Roles**. For the OIDC provider, put its ARN in `ExistingGitHubOidcProviderArn` instead. |

Then start again:

1. **Delete the failed stack** (**CloudFormation → nextshop → Delete**). A `ROLLBACK_COMPLETE` stack can't be updated,
   and the new stack must be called `nextshop` too, because stack-deploy updates the stack by that name.
2. **Create the stack again** from the top of this step. SES sends the sender a new verification email.

The rollback removes the bucket and the `nextshop-cfn-exec` role along with everything else; it may leave a snapshot of
the empty data volume, which costs about nothing and doesn't get in the way of a retry. Delete it (**EC2 → Snapshots**)
whenever you like.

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
| `google-client-id`, `google-client-secret` | Asked. A blank client ID leaves Google sign-in off ("not configured") and skips the secret. A client ID makes the secret required (typed hidden): auth-service won't start with only one of the two. |
| `customer-allowlist` | Asked: the testers' emails, comma-separated, in lowercase. Required: the script re-asks on a blank answer, and auth-service won't start without it. |

The reset-email sender isn't asked for: the stack already made `/nextshop/prod/mail-from` from `MailFromAddress`.

Re-running the script keeps existing values; `bash cloudshell-secrets.sh --overwrite` offers to replace them one by
one. If the script can't read a parameter for any reason other than "not found" (throttling, a missing permission), it
stops, so a re-run never mistakes an existing secret for a missing one and replaces it. No value ever goes on a command
line. The full list, with the stack's own parameters, is in
[env-matrix.md](env-matrix.md#production-ssm-parameters-nextshopprod).

## 4. Confirm the SES and budget emails

- **SES sender.** AWS emailed the `MailFromAddress` a verification link when the stack created the identity. Click
  it. The link expires 24 hours after it was sent; if it has, open **SES → Identities →** the address and choose
  **Resend**. Until the address is verified, auth-service can't send mail.
- **Spam.** A free-mailbox sender, such as a gmail.com address, can't pass DMARC when SES sends for it: that needs
  DKIM or a MAIL FROM domain on the sender's own domain. Reset emails may land in spam, so tell the testers to look
  there and mark the first one "Not spam". A sender on a domain you control, verified with Easy DKIM, is the later fix
  ([Custom domain later](#custom-domain-later)).
- **SES testers.** New SES accounts are in the **sandbox**: they can send only to verified addresses. Each tester who
  should get password-reset emails must be verified too: **SES → Identities → Create identity → Email address**, or
  `aws sesv2 create-email-identity --region ap-south-1 --email-identity tester@example.com` in CloudShell. Type every
  address in lowercase: Better Auth stores and mails addresses in lowercase, and SES matches verified addresses
  exactly, so a tester verified as `Alex.Tester@example.com` never gets the mail sent to `alex.tester@example.com`. Each
  tester clicks their link within 24 hours. Leaving the sandbox needs a support request and isn't necessary for 4–5
  people.
- **Budget.** Its name is generated: under **Billing → Budgets** it's the monthly cost budget with a $25 limit
  (`MonthlyBudgetUsd`), and the stack's **Resources** tab shows its name as `MonthlyBudget`'s physical ID. AWS Budgets
  emails `AlertEmail` a verification link from an `@aws.com` address; it's valid for 12 hours. Open it while signed in
  to this AWS account, then open the budget and check that the alert recipient shows **Active**. If it shows
  **Pending**, resend the verification from there. Until the recipient is Active, no alert is sent. The forecast alert
  also needs about five weeks of usage data before it can fire. An "access denied" page under Billing means IAM access
  to Billing is still off (see Before you start).

## 5. Put the stack outputs into the workflows

The workflows in nextshop-infra keep their non-secret AWS constants in the `env:` block at the top of each file. The
descriptions of the role ARN outputs name the constant each one fills. Until the role ARNs are set, the AWS steps skip
themselves. `VPS_HOST`, in the same `env:` block of `deploy-app.yml`, wins over all of them: while it's set, every
deploy goes to the Oracle VM (step 7 empties it).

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

Leave `smoke.yml` alone for now. It runs on a daily schedule and would fail every day until the site exists, so its
`PUBLIC_URL` is set in step 8, after the first deploys.

Commit to `main`:

```sh
git add .github/workflows
git commit -m "ci: point the workflows at the nextshop stack"
git push
```

Every app's `deploy.yml` calls `deploy-app.yml@main`, so the values apply to all of them at once. They aren't secrets:
the `nextshop-deploy` role only trusts tokens from a `dmitra088/nextshop-*` repo's `main` branch whose job runs this
exact workflow file from nextshop-infra's `main`. If `DEPLOY_ENABLED` is already on (step 0), a push to an app's `main`
now deploys for real, so push nothing to the app repos until step 8.

## 6. Run sync-host

**nextshop-infra → Actions → sync-host → Run workflow.** It uploads `deploy/` to `s3://<bucket>/deploy/` and sends the
`nextshop-sync` document to the instance. On the host, `bin/sync.sh` then:

1. checks that the first boot finished: its last step creates `/var/lib/nextshop/bootstrap-complete`. Without that
   file, sync prints the end of `/var/log/nextshop-bootstrap.log` and stops (see below);
2. mirrors the folder to `/opt/nextshop/`;
3. installs two systemd files from `deploy/systemd/`: a drop-in that keeps Docker from starting without the data volume
   (otherwise, after a reboot with a late mount, Postgres could start an empty database on the root disk), and
   `nextshop-imds-guard.service`, which runs `bin/imds-guard.sh` just before Docker starts (so the rules are in place
   before Docker restarts any container after a reboot). It enables that unit and runs the guard straight away;
4. renders `/srv/nextshop/env/<app>.env` from SSM (`render-env.sh`). It stops if a required parameter is missing
   (`mail-from` included), or if only one of `google-client-id` and `google-client-secret` is set;
5. starts Postgres, which creates the app roles and databases on its first start, and runs `postgres/ensure.sh`;
6. starts Caddy;
7. prints the host report (`bin/report.sh`, no secrets).

The guard lets only auth-service, which sends mail through SES with the instance role, reach the instance metadata
service from a container. The zones, Caddy and Postgres can't reach it, so they can't get the instance role's
credentials, which could decrypt every `/nextshop/prod` secret and read the database backups. Caddy and Postgres also
run without raw sockets, so they can't forge auth-service's address. The host itself is unaffected.

The run prints the host's output (expand **host output** in the log), ending with the report and `sync complete`. At
this stage the report shows only Postgres and Caddy, and its metadata probes say `not running`; step 11 reads it again.
sync-host is safe to run any time, and it never changes image tags. It also runs on every push to `main` that touches
`deploy/**`.

- **Stopped at the first-boot check:** the end of the bootstrap log is under **host errors** in the run. Fix the cause
  (a download or a package mirror that failed, for example), then open a shell on the host
  ([runbooks.md](runbooks.md#open-a-shell-on-the-host)), run `sudo bash /var/lib/cloud/instance/scripts/part-001`
  (the first-boot script; it's safe to repeat), and run sync-host again.
- **Stopped in render-env:** the message, also under **host errors**, names the parameter and what creates it. Fix it,
  usually by running `bash cloudshell-secrets.sh` again (it asks only for what's missing; `--overwrite` replaces a
  value), and run sync-host again.

## 7. Turn on deploys

**If the site is on the Oracle VM** (`VPS_HOST` is set in `.github/workflows/deploy-app.yml`), empty `VPS_HOST` first
and push that to nextshop-infra's `main` ([deploy/vps/README.md](../deploy/vps/README.md#moving-to-aws-later), step
2). Until then `VPS_HOST` wins over the AWS constants, and every deploy, step 8's included, goes to the VM.

Run this even if you did step 0, since deploys were paused on 2026-11-20 ([runbooks.md](runbooks.md#pause-deploys));
a repeat run changes nothing:

```sh
node scripts/set-repo-vars.mjs --dry-run
node scripts/set-repo-vars.mjs
```

This sets the repo variable `DEPLOY_ENABLED=true` on storefront, checkout, account, admin and auth-service. From now on
every push to their `main` deploys. catalog-service and order-service stay off until Phase 2 (`--phase2`).

## 8. First deploys, in order

auth-service first: every zone checks sessions against it. Then the default zone, then the rest.

**The storefront needs catalog-service.** Since web-kit 0.2.0 its catalog pages call catalog-service, and in
production its start-up check refuses to run without `CATALOG_INTERNAL_URL`, which `render-env.sh` doesn't write yet.
That line and catalog-service's own deploy come with the backend's B1b and B7
([backend/README.md](backend/README.md#phases)). Until then a storefront deploy fails its health check, and on a
first deploy `deploy.sh` has no earlier tag to return to: it removes the container, leaving the site without its
default zone. So until catalog-service is deployed and `render-env.sh` writes that line, leave `storefront` out of the
loop below (it stops at the first failure, so the zones after it wouldn't deploy either). The smoke test below and
step 11's `/healthz` check wait for the storefront too; B7 can start without it.

```sh
# Git Bash
for repo in auth-service storefront checkout account admin; do
  url=$(gh workflow run deploy.yml -R "dmitra088/nextshop-$repo" --ref main 2>&1 | grep -o 'https://[^ ]*/actions/runs/[0-9]*')
  [ -n "$url" ] || { echo "$repo: gh printed no run URL"; break; }
  gh run watch "${url##*/}" -R "dmitra088/nextshop-$repo" --exit-status || break
done
```

`gh workflow run` prints the URL of the run it started, and the loop watches exactly that run, stopping at the first
failure. That needs a gh that prints the URL: 2.87 or later (`gh --version`; 2.102 does). With an older gh, or if the
loop stops with "gh printed no run URL", use **Actions → Deploy → Run workflow** in each repo instead, one after
another, and wait for each run to go green before starting the next.

Each run builds an arm64 image on an `ubuntu-24.04-arm` runner, pushes `nextshop/<app>:sha-<commit>` to ECR, has SSM
run `deploy.sh` on the instance, waits for it (up to 15 minutes, printing the host's output), and finally fetches the
app's health path through CloudFront until it reports the new commit SHA. auth-service's `/api/auth/ok` carries no
SHA, so for it a 200 is enough. A deploy takes about 5–10 minutes; the first one is slower unless step 0 filled the
build cache. A running deploy is never cancelled. While it runs, only the newest waiting run of the same app is kept;
older waiting runs are cancelled, so the latest commit wins.

If a container doesn't turn healthy, `deploy.sh` puts the previous tag back (on a first deploy it removes the
container) and the run fails with the container's last log lines. If a first deploy fails on a timeout instead, the
instance may be short of CPU credits: a t4g starts with none and earns 24 an hour (**EC2 → the instance →
Monitoring**, CPU credit balance). Wait a few minutes and run it again.

To retry, start a new run (the loop above, or **Run workflow**) or use **Re-run all jobs**. After a fix to
`deploy-app.yml` (a typo in a constant, say), don't use **Re-run failed jobs**: it reuses the `deploy-app.yml` of the
first attempt.

When all five are green, turn on the smoke test. Set `PUBLIC_URL` in `.github/workflows/smoke.yml` to the `PublicUrl`
output, then:

```sh
git add .github/workflows/smoke.yml
git commit -m "ci: smoke-test the production site"
git push
gh workflow run smoke.yml -R dmitra088/nextshop-infra
```

The smoke workflow checks `/`, `/cart`, `/account` (307 to `/login`), `/admin/login` and `/api/auth/ok` through
CloudFront, and from now on it also runs daily at 02:17 UTC (07:47 IST).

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
# Git Bash or CloudShell
curl -s https://dXXXX.cloudfront.net/healthz                    # {"ok":true,"service":"storefront","sha":"…"}
curl -s https://dXXXX.cloudfront.net/checkout-static/healthz
curl -s https://dXXXX.cloudfront.net/account-static/healthz
curl -s https://dXXXX.cloudfront.net/admin-static/healthz
curl -s https://dXXXX.cloudfront.net/api/auth/ok                # {"ok":true}
curl -s -o /dev/null -w '%{http_code} %{redirect_url}\n' https://dXXXX.cloudfront.net/account   # 307 …/login?next=%2Faccount
```

In Windows PowerShell 5.1, `curl` is an alias for `Invoke-WebRequest`. Type `curl.exe` instead, and `NUL` for
`/dev/null`:

```powershell
curl.exe -s https://dXXXX.cloudfront.net/healthz
curl.exe -s -o NUL -w '%{http_code} %{redirect_url}\n' https://dXXXX.cloudfront.net/account
```

Then by hand: register or sign in with email, sign in with Google, reset a password (the email arrives from SES; with a
free-mailbox sender, look in spam), sign in at `/admin/login` as the admin, and check that a customer at `/admin` sees
"This account doesn't have admin access".

**The host.** Run **sync-host** again and read the report at the end of its host output:

- every container running (Caddy has no healthcheck; the rest show `(healthy)`), the apps on their `sha-…` image tags;
- memory under each cap (caddy 64m, postgres 384m, auth-service 192m, each zone 256m), with `oom_killed=false` and no
  restarts;
- the guard rules in place, `storefront: IMDS blocked` and `auth-service: IMDS reachable`.

On the host, `sudo bash /opt/nextshop/bin/report.sh` prints the same report. The first backup appears in the bucket the
morning after (it runs at 02:00 IST); the report lists the latest three, and `sudo /opt/nextshop/bin/restore.sh` lists
them all.

**Playwright.** The contract suite can check production too, but only its read-only part: `routing.spec.ts` (plain
GET requests) and `guards.spec.ts` (page loads with a junk session cookie). Neither signs anyone up or writes anything.
Name those two files, and leave `E2E_CUSTOMER_*`, `E2E_ADMIN_*` and `E2E_SCREENSHOTS` unset: `sessions.spec.ts` must
not run against production, because its four sign-ins from one address trip Better Auth's limit of 3 per 10 seconds.
The tests that need a zone's local port skip themselves.

```sh
E2E_BASE_URL=https://dXXXX.cloudfront.net npm run e2e -- --project=desktop tests/routing.spec.ts tests/guards.spec.ts   # Git Bash
```

```powershell
$env:E2E_BASE_URL = "https://dXXXX.cloudfront.net"
npm run e2e -- --project=desktop tests/routing.spec.ts tests/guards.spec.ts
Remove-Item Env:E2E_BASE_URL     # so later local runs don't hit production
```

## Day to day

| Change | How it ships |
|---|---|
| App code (a zone or a service) | Push to `main` → `deploy.yml` → that one app is rebuilt and redeployed |
| A kit | Release it, then bump the consumers ([runbooks.md](runbooks.md#release-a-kit-and-roll-it-out)); each consumer's push deploys it |
| `deploy/` (compose, Caddyfile, host scripts, systemd files) | Push to nextshop-infra `main` → `sync-host` runs → the host syncs and prints its report. Changed app settings apply when that app is next recreated (redeploy it). |
| `aws/stack.yaml` | Push it, then **nextshop-infra → Actions → stack-deploy → Run workflow**. It creates a change set, prints it (also in the run summary) and executes it in the same run: clicking **Run** is the approval (the job has no environment with required reviewers). To see a change first, create a change set from the new template in the console (**CloudFormation → nextshop → Stack actions → Create change set for current stack**), check it for `Replacement: True` rows and for any `Modify` on `Instance` (a UserData edit stops and starts the instance), then delete it. Parameters keep their current values, so a parameter you add to the template needs a `Default`. |
| A stack parameter, such as `MailFromAddress` or `AlertEmail` | stack-deploy can't change it (it keeps the current values). Use **CloudFormation → nextshop → Update**, keep the existing template and change the value. A new `MailFromAddress` needs its SES link clicked, then sync-host and an auth-service redeploy. A new `AlertEmail` gets its own Budgets verification link, valid for 12 hours (step 4). |
| A secret or setting in SSM | Change the parameter, run `sync-host`, recreate the app ([runbooks.md](runbooks.md)) |

**Patching the OS.** The AMI is pinned, so the instance isn't replaced by stack updates. Patch in place from Session
Manager in a quiet hour: `sudo dnf upgrade --releasever=latest -y`, then `sudo reboot`. Docker and the containers come
back on their own (`restart: unless-stopped`), and the IMDS guard is re-applied just before Docker starts. Docker waits for
the data volume (sync-host installed that rule): if `/srv/nextshop` doesn't mount, Docker and the site stay down rather
than let Postgres start an empty database on the root disk. Check with `findmnt /srv/nextshop` and
`systemctl status docker` in Session Manager. Changing `AmiId` instead (a console update) replaces the instance, and
the replacement fails while the data volume is still attached to the old one: plan it as maintenance
([aws/README.md](../aws/README.md#change-it-later)).

## Rollback

- **Re-run an older deploy.** In the app's repo, open an earlier green run of **Deploy** and choose **Re-run all
  jobs**. It rebuilds that commit and deploys `sha-<that commit>` with the current `deploy-app.yml` (**Re-run failed
  jobs** would keep the `deploy-app.yml` of the original run). GitHub allows re-runs only within 30 days of the original
  run; for anything older, revert the commit on `main` or use the host rollback below.
- **Or redeploy an older tag on the host**, which skips the build. The image must still be in ECR, which keeps the
  last 5 per app; the host also keeps the previous image locally. Tags are `sha-` plus the full 40-character commit
  SHA. In a Session Manager shell:

  ```sh
  cat /srv/nextshop/images.env                     # the current tags
  sudo docker image ls --format '{{.Repository}}:{{.Tag}}  {{.CreatedSince}}' | grep /nextshop/storefront:   # the images the host keeps
  sudo /opt/nextshop/bin/deploy.sh storefront sha-1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b   # the full SHA
  ```

  The instance role can't list ECR. To see every tag still in ECR, run this in CloudShell instead:

  ```sh
  aws ecr describe-images --region ap-south-1 --repository-name nextshop/storefront \
    --query 'sort_by(imageDetails,&imagePushedAt)[].[imagePushedAt,imageTags[0]]' --output text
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
   app: Better Auth's base URL comes from it, and the zones send it as the `Origin` of their calls to auth-service.
5. **Google:** add the new authorized domain, origin and redirect URI
   (`https://shop.example.com/api/auth/callback/google`) to the client ([google-oauth.md](google-oauth.md)).
6. **Workflows:** update `PUBLIC_URL` in `smoke.yml`, and in `deploy-app.yml` if you set it there (empty means it's
   read from SSM).
7. **Sender (optional):** an address on your own domain also fixes the spam problem from step 4. Verify the domain in
   SES with Easy DKIM (**SES → Identities → Create identity → Domain**, then add the three CNAME records it shows), and
   pick an address on it that you can receive mail at. `MailFromAddress` is a stack parameter and stack-deploy keeps
   parameter values, so change it with a console update: **CloudFormation → nextshop → Update**, keep the existing
   template, enter the new address. The stack changes the SES identity, `/nextshop/prod/mail-from` and the instance
   role's send permission together. Click the new SES verification link, then run sync-host and redeploy auth-service.

Cookies belong to a host name, so everyone signs in again on the new domain. Keep the old CloudFront name working
until the switch is done.
