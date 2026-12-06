# AWS cost

NextShop is built to run on one small instance in **ap-south-1 (Mumbai)**, behind CloudFront. This page covers what
that costs, the Free Plan rules that decide who pays, the charges to avoid, and how to tear it all down. No stack runs
yet: the live demo is on an Oracle Cloud VM for now ([deploy/vps/README.md](../deploy/vps/README.md)).

Prices are on-demand ap-south-1 prices from AWS's public price list (2026-10-15), before tax. They move over time;
check the AWS pricing pages or the **Billing → Bills** page for the real numbers. If AWS India bills the account, 18%
GST is added.

## Summary

| Period | About per month | Paid by |
|---|---|---|
| Now to **2026-12-31** | **≈ $6.8**: public IPv4 $3.65 + EBS $2.74 + under $0.50 for ECR, S3 and SES. The t4g.small trial covers the instance if it applies to the account ([The Free Plan](#the-free-plan)); if it doesn't, ≈ $15 | Free Plan credits |
| From **2027-01-01** | **≈ $15**: adds the t4g.small instance, $8.18 | Credits while they last, then your card on the paid plan |

With 18% GST the two totals come to about $8 and $17.70.

The stack's budget is **$25 a month** (`MonthlyBudgetUsd`). It counts costs before credits and includes tax, and it
emails `AlertEmail` at 80% of actual spend and at 100% of forecast spend. The forecast alert needs about 5 weeks of
usage data before it can fire.

## Line items

| Item | Now → 2026-12-31 | From 2027 | Notes |
|---|---|---|---|
| EC2 t4g.small (2 vCPU, 2 GiB, arm64) | $0 (trial) | $8.18 | $0.0112 an hour. AWS's t4g.small free trial covers 750 hours a month until 2026-12-31, if it applies to the account ([below](#the-free-plan)). `CreditSpecification: standard`, so surplus CPU credits are never billed. |
| Public IPv4 (the Elastic IP) | $3.65 | $3.65 | $0.005 an hour for every public IPv4 address, attached or idle. |
| EBS gp3: 20 GB root + 10 GB data | $2.74 | $2.74 | $0.0912 per GB-month. Baseline IOPS and throughput are included. |
| CloudFront | $0 | $0 | The always-free tier covers 1 TB out and 10 M requests a month, on the Free Plan too. Origin fetches from EC2 to CloudFront cost nothing. |
| ECR (`nextshop/<app>`, last 5 images each) | cents | cents | $0.10 per GB-month; five deployable apps with five arm64 images each is a couple of GB at most. |
| S3 backup bucket | cents | cents | One gzipped dump a night, expired after 30 days. |
| SES | cents | cents | $0.10 per 1,000 emails; NextShop sends only password-reset mail. |
| SSM Parameter Store, Session Manager, Run Command | $0 | $0 | Standard parameters, Session Manager and Run Command are free. |
| AWS Budgets | $0 | $0 | One cost budget with email alerts. Budgets without actions are free. |
| EBS snapshot of the data volume | — | — | Only exists after the stack replaces or deletes the volume: $0.05 per GB-month of data it holds, so at most $0.50 for 10 GB. |

A t4g gets no launch credits, and in standard mode it can't spend credits it hasn't earned. The instance's CPU credit
balance starts at zero, earns 24 credits an hour (a 20% baseline per vCPU), and AWS sets it back to zero when the trial
ends. While the balance is empty the CPU is held to that baseline, so the first boot and the first deploys can be slow.
Nothing extra is billed.

## The Free Plan

AWS accounts opened since July 2025 choose between a **Free Plan** and a paid plan. NextShop's account is on the Free
Plan, which comes with promotional credits that pay for most services, this stack included.

- **The Free Plan and its credits end 6 months after sign-up, or sooner if the credits run out.** Some AWS pages give
  the credits 12 months; **Billing → Credits** shows the actual dates.
- **Before it ends, upgrade to the paid plan** (Billing console → **Upgrade plan**). AWS says unused credits keep
  applying after the upgrade until they expire. Upgrade before anyone beyond the testers signs up, too: AWS's terms
  describe Free Plan accounts as being for evaluation, not for sensitive data.
- **If you don't upgrade, AWS suspends the account** and the site goes down. After 90 days the account is closed and
  its resources deleted, the database volume and the backups with them.
- Watch the credit balance under **Billing → Credits**, and put a reminder in your calendar a few weeks before the
  six-month mark. AWS also emails alerts about the credit balance and the plan's end.
- The Billing pages need **IAM access to billing**, which only the root user can turn on: the account name (top right)
  → **Account** → **IAM user and role access to Billing information** → **Edit** → tick **Activate IAM Access** →
  **Update**. Until then an IAM user gets "access denied" on Bills, Credits and Budgets, even with AdministratorAccess.

**The t4g.small trial may not apply on the Free Plan.** AWS's pages disagree: the EC2 FAQ enrolls every account in the
trial until 2026-12-31, while the Billing guide says Free Plan accounts get only the Always Free offers. A day after
the stack is created, look at **Billing → Bills**: t4g.small hours at $0 mean the trial applies. If they're charged,
the credits pay for the instance from day one, about $15 a month in all instead of $6.8. From 2027 the instance is
billed either way.

## Avoid these silent costs

The stack and the account are set up to avoid them. Keep it that way when you change either.

| Avoid | Why it matters | What NextShop does instead |
|---|---|---|
| **IAM Identity Center** (its organization instance), **AWS Organizations**, **Control Tower** | Each one creates or joins an organization, which upgrades a Free Plan account to the paid plan and ends its credits at once. It can't be undone. | An IAM user with MFA and AdministratorAccess; none of the three is turned on |
| **NAT gateway** | About $41 a month before data charges, the biggest silent cost in small VPCs | One public subnet with no private subnets, so nothing needs NAT |
| **CloudWatch log shipping** (awslogs driver, CloudWatch agent) | Ingestion is charged per GB, plus storage | Docker's `local` log driver on the instance (10 MB × 3 per container); read logs over Session Manager |
| **Customer-managed KMS keys** | $1 a month per key, plus requests | AWS-managed keys: `aws/ssm` for SecureStrings, `aws/ebs`, SSE-S3 for the bucket |
| A load balancer | An ALB starts around $17.50 a month | CloudFront goes straight to the instance |
| RDS | Even the smallest instance costs more than this whole stack | Postgres in a container, data on its own EBS volume |
| Secrets Manager | $0.40 per secret per month | SSM Parameter Store SecureStrings |
| Detailed monitoring, GuardDuty, Inspector, Config | Per-resource or per-event charges after their trials | Not enabled |
| Leftover Elastic IPs, volumes and snapshots | Billed whether used or not | They belong to the stack, which removes them; only the final data snapshot and two kept resources, the bucket and the `nextshop-cfn-exec` role, stay behind (below) |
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

4. **Stop the instance:** **EC2 → Instances → nextshop → Instance state → Stop**. Postgres shuts down cleanly and the
   data volume is unmounted before CloudFormation detaches it. Detaching a mounted volume can hang the deletion, and
   the final snapshot would only be crash-consistent.
5. **Delete the stack:** **CloudFormation → the `nextshop` stack → Delete**. It takes 15 minutes or more, mostly
   while CloudFront disables and removes the distribution. The data volume has `DeletionPolicy: Snapshot`, so
   CloudFormation takes a final snapshot of it before deleting it.
6. **Empty and delete the bucket.** The template keeps it (`DeletionPolicy: RetainExceptOnCreate`) so a stack
   deletion can't take the backups with it. It's versioned, so empty it in the console: **S3 → the bucket → Empty**, which removes every
   version and delete marker (`aws s3 rm --recursive` would leave the old versions behind). Then **Delete** the bucket.
7. **Delete the role `nextshop-cfn-exec`:** **IAM → Roles → nextshop-cfn-exec → Delete**, once the stack is gone. The
   template keeps it too (`DeletionPolicy: RetainExceptOnCreate`): after the first stack-deploy, CloudFormation runs
   every operation on the stack with this role, the deletion included, so deleting the role with the stack would stop
   the deletion halfway. It costs nothing, but a new `nextshop` stack can't be created while it exists.
8. **Release nothing else.** The instance, Elastic IP, volumes, VPC, security group, CloudFront distribution, ECR
   repositories, the other IAM roles, Run Command documents, the stack's SSM parameters (`public-url`, `origin-verify`,
   `mail-from`, `bucket`, `instance-id`), the SES sender identity and the budget all belong to the stack and go with
   it. The GitHub OIDC provider goes too if the stack created it; if you passed `ExistingGitHubOidcProviderArn`, the
   stack never owned it.
9. **Afterwards:**
   - The final snapshot is in **EC2 → Snapshots** (at most $0.50 a month). Delete it once you're sure you won't need
     the data.
   - The SecureStrings under `/nextshop/prod/` (made by `aws/cloudshell-secrets.sh`) and any SES tester identities
     were created outside the stack. They cost nothing; delete them if you like (`aws ssm delete-parameters --names
     …`, SES → Identities).
   - Uploading the template in the console created a `cf-templates-…-ap-south-1` bucket. It costs next to nothing;
     empty and delete it if nothing else uses it.
   - Check **Billing → Bills** the next day: apart from the snapshot, nothing should be accruing.

Stopping the instance instead of deleting the stack saves only the instance hours (nothing while the trial covers
them). The IPv4 address, the volumes and the rest keep billing.

### After a failed create

If creating the stack fails, CloudFormation rolls it back and leaves it in `ROLLBACK_COMPLETE`. Nothing in it bills,
but the name `nextshop` stays taken until you delete it. The rollback removes the bucket and the `nextshop-cfn-exec`
role too (`RetainExceptOnCreate`), so neither gets in the way of a retry. Before you create the stack again:

1. **CloudFormation → the `nextshop` stack → Delete.**
2. **EC2 → Snapshots**, now or later: delete the data volume's snapshot if the rollback made one. It doesn't block a
   retry and costs next to nothing, but every failed attempt can leave another.

The first `CREATE_FAILED` event on the stack's **Events** tab names the cause; fix it before you try again.
