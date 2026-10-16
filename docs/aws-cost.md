# AWS cost

NextShop runs on one small instance in **ap-south-1 (Mumbai)**, behind CloudFront. This page covers what that costs,
the Free Plan rules that decide who pays, the charges to avoid, and how to tear it all down.

Prices are approximate (on-demand, ap-south-1, before tax) and move over time; check the AWS pricing pages or the
**Billing → Bills** page for the real numbers.

## Summary

| Period | About per month | Paid by |
|---|---|---|
| Now to **2026-12-31** | **≈ $6**: public IPv4 $3.65 + EBS ≈ $2.4 + pennies for ECR, S3 and SES | Free Plan credits |
| From **2027-01-01** | **≈ $18–20**: adds the t4g.small instance, ≈ $12 | Credits while they last, then your card on the paid plan |

The budget alarm in the stack watches for about **$25/month** (excluding credits), with alerts at 80% of actual and
100% of forecast spend.

## Line items

| Item | Now → 2026-12-31 | From 2027 | Notes |
|---|---|---|---|
| EC2 t4g.small (2 vCPU, 2 GiB, arm64) | $0 | ≈ $12 | AWS's t4g.small free trial covers 750 hours a month until 2026-12-31. `CreditSpecification: standard`, so surplus CPU credits are never billed. |
| Public IPv4 (the Elastic IP) | $3.65 | $3.65 | $0.005 an hour for every public IPv4 address, attached or idle. |
| EBS gp3: 20 GB root + 10 GB data | ≈ $2.4 | ≈ $2.4 | About $0.08 per GB-month. Baseline IOPS and throughput are included. |
| CloudFront | $0 | $0 | The always-free tier covers 1 TB out and 10 M requests a month. Origin fetches from EC2 to CloudFront cost nothing. |
| ECR (`nextshop/<app>`, last 5 images each) | cents | cents | $0.10 per GB-month; five deployable apps with five arm64 images each is a couple of GB at most. |
| S3 backup bucket | cents | cents | One gzipped dump a night, expired after 30 days. |
| SES | cents | cents | $0.10 per 1,000 emails; NextShop sends only password-reset mail. |
| SSM Parameter Store, Session Manager, Run Command | $0 | $0 | Standard parameters and Session Manager are free. |
| AWS Budgets | $0 | $0 | One cost budget with email alerts. |
| EBS snapshot of the data volume | — | — | Only exists after the stack replaces or deletes the volume: about $0.05 per GB-month, so ≈ $0.50 for 10 GB. |

## The Free Plan

AWS accounts opened since July 2025 choose between a **Free Plan** and a paid plan. NextShop's account is on the Free
Plan, which comes with promotional credits that pay for most services, this stack included.

- **The Free Plan ends 6 months after sign-up, or sooner if the credits run out.**
- **Before it ends, upgrade to the paid plan** (Billing console → **Upgrade plan**). AWS says unused credits keep
  applying after the upgrade until they expire.
- **If you don't upgrade, AWS suspends the account**, and after 90 days it is closed and its resources deleted.
  That would take the site, the database volume and the backups with it.
- Watch the credit balance under **Billing → Credits**, and put a reminder in your calendar a few weeks before the
  six-month mark.

The t4g.small trial (free until 2026-12-31) is separate from the credits; from 2027 the instance is billed like
everything else.

## Avoid these silent costs

The stack is built to avoid them. Keep it that way when you change it.

| Avoid | Why it matters | What NextShop does instead |
|---|---|---|
| **NAT gateway** | About $30–40 a month before data charges, the biggest silent cost in small VPCs | One public subnet with no private subnets, so nothing needs NAT |
| **CloudWatch log shipping** (awslogs driver, CloudWatch agent) | Ingestion is charged per GB, plus storage | Docker's `local` log driver on the instance (10 MB × 3 per container); read logs over Session Manager |
| **Customer-managed KMS keys** | $1 a month per key, plus requests | AWS-managed keys: `aws/ssm` for SecureStrings, `aws/ebs`, SSE-S3 for the bucket |
| A load balancer | An ALB starts around $16 a month | CloudFront goes straight to the instance |
| RDS | Even the smallest instance costs more than this whole stack | Postgres in a container, data on its own EBS volume |
| Secrets Manager | $0.40 per secret per month | SSM Parameter Store SecureStrings |
| Detailed monitoring, GuardDuty, Inspector, Config | Per-resource or per-event charges after their trials | Not enabled |
| Leftover Elastic IPs, volumes and snapshots | Billed whether used or not | They belong to the stack, which removes them; only the final data snapshot and the (retained) bucket stay behind (below) |
| A Route 53 hosted zone | $0.50 a month | Not needed until a custom domain |

## Tear it all down

Do these in order. Afterwards nothing is billed except the final data-volume snapshot, until you delete that too.

1. **Pause deploys** so pushes don't try to deploy into a stack that's going away:

   ```sh
   node scripts/set-repo-vars.mjs --disable              # add --phase2 if you enabled those too
   ```

2. **Keep a copy of the data** (optional). In CloudShell:
   `aws s3 cp s3://<bucket>/backups/<YYYY-MM-DD>.sql.gz .`, then **Actions → Download file**. The bucket name is the
   stack's `BucketName` output, also in SSM `/nextshop/prod/bucket`.
3. **Delete the ECR images.** The template's repositories have `EmptyOnDelete: true`, so deleting the stack removes
   their images too. Deleting them first is harmless and is the fix if the stack deletion ever stops on a non-empty
   repository: **ECR → Repositories → `nextshop/<app>`** → select all images → **Delete**, or in CloudShell:

   ```sh
   for app in storefront checkout account admin auth-service catalog-service order-service; do
     ids=$(aws ecr list-images --repository-name "nextshop/$app" --query 'imageIds[*]' --output json 2>/dev/null)
     [ -n "$ids" ] && [ "$ids" != "[]" ] && aws ecr batch-delete-image --repository-name "nextshop/$app" --image-ids "$ids"
   done
   ```

4. **Delete the stack:** **CloudFormation → the `nextshop` stack → Delete**. It takes 15 minutes or more, mostly
   while CloudFront disables and removes the distribution. The data volume has `DeletionPolicy: Snapshot`, so
   CloudFormation takes a final snapshot of it before deleting it.
5. **Empty and delete the bucket.** The template keeps it (`DeletionPolicy: Retain`) so a stack deletion can't take
   the backups with it. It's versioned, so empty it in the console: **S3 → the bucket → Empty**, which removes every
   version and delete marker (`aws s3 rm --recursive` would leave the old versions behind). Then **Delete** the bucket.
6. **Release nothing else.** The instance, Elastic IP, volumes, VPC, security group, CloudFront distribution, ECR
   repositories, IAM roles, Run Command documents, the stack's SSM parameters (`public-url`, `origin-verify`, `bucket`,
   `instance-id`), the SES sender identity and the budget all belong to the stack and go with it. The GitHub OIDC
   provider goes too if the stack created it; if you passed `ExistingGitHubOidcProviderArn`, the stack never owned it.
7. **Afterwards:**
   - The final snapshot is in **EC2 → Snapshots** (about $0.50 a month). Delete it once you're sure you won't need
     the data.
   - The SecureStrings under `/nextshop/prod/` (made by `aws/cloudshell-secrets.sh`) and any SES tester identities
     were created outside the stack. They cost nothing; delete them if you like (`aws ssm delete-parameters --names
     …`, SES → Identities).
   - Check **Billing → Bills** the next day: apart from the snapshot, nothing should be accruing.

Stopping the instance instead of deleting the stack saves only the instance hours (and only from 2027). The IPv4
address, the volumes and the rest keep billing.
