# aws/: the CloudFormation stack

`stack.yaml` is the whole AWS side: a VPC with one public subnet (no NAT), the EC2 host with its data volume and
Elastic IP, CloudFront with AWS's managed security-headers policy, seven ECR repositories, the backup/deploy bucket,
SSM parameters and Run Command documents, the SES sender, a cost budget, and the GitHub OIDC roles. It's
region-agnostic; NextShop uses `ap-south-1`.

> While the AWS account waits for CloudFront verification, the site runs on an Oracle Cloud VM instead
> ([deploy/vps/README.md](../deploy/vps/README.md)). While `VPS_HOST` is set in `.github/workflows/deploy-app.yml`,
> every deploy run goes to that VM, whatever the AWS constants hold.

## Create it once (console)

[docs/deploy.md](../docs/deploy.md) has every step in full. In short:

0. Check the account first ([docs/deploy.md](../docs/deploy.md#0-pre-flight), step 0):
   - It's a classic account: the console's top bar has a Region selector. An account from AWS's new sign-up flow is
     pinned to one Region and can't use `ap-south-1`.
   - The EC2 vCPU quota is at least 2 (a t4g.small has 2). If it's lower, request an increase in Service Quotas and
     wait for it before creating the stack:
     ```sh
     aws service-quotas get-service-quota --service-code ec2 --quota-code L-1216C47A --query Quota.Value
     ```
   - Optional: create a throwaway pay-as-you-go CloudFront distribution (any origin), then disable and delete it. A
     new account can be refused with "Your account must be verified before you can add new CloudFront resources",
     which a free Account and billing support case clears (expect days). Finding out first saves a stack rollback.
   - Recommended only while `VPS_HOST` in `deploy-app.yml` is empty: turn on deploys (step 7) and run each app's
     deploy once. With `VPS_HOST` and `DEPLOY_ROLE_ARN` both empty a run only builds the arm64 image, so a Dockerfile
     problem shows up before the stack exists. While `VPS_HOST` is set, skip this: a run deploys that app's `main` to
     the VM.
1. In CloudShell (in the target region), look up two parameter values:
   ```sh
   aws ssm get-parameter --name /aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-arm64 --query Parameter.Value --output text
   aws ec2 describe-managed-prefix-lists --filters Name=prefix-list-name,Values=com.amazonaws.global.cloudfront.origin-facing --query 'PrefixLists[0].PrefixListId' --output text
   openssl rand -hex 32        # OriginVerifySecret
   aws iam list-open-id-connect-providers   # a token.actions.githubusercontent.com ARN here goes in ExistingGitHubOidcProviderArn
   ```
2. CloudFormation, then **Create stack**: upload `stack.yaml`, name it `nextshop`, fill in the parameters, and
   acknowledge IAM resources with custom names. `MailFromAddress` must be lowercase (the template refuses capitals: the
   instance role's SES send permission compares it exactly). A Gmail address works, but mail sent from it through SES
   can't pass DMARC, so some reset mail lands in spam; a sender on your own domain with Easy DKIM is the later fix.
3. Click the verification links in time. SES emails `MailFromAddress` during stack creation, and its link expires after
   24 hours (**SES → Identities →** the address **→ Resend**). AWS Budgets emails `AlertEmail` from an @aws.com address;
   open that link within 12 hours while signed in to this AWS account, or the budget never alerts anyone (the budget's
   page has **Resend verification**). While SES is in the sandbox, verify each tester's address too
   (**SES → Identities**), typed in lowercase: Better Auth mails the lowercased address, and SES matches verified
   addresses case-sensitively.
4. Upload `cloudshell-secrets.sh` to CloudShell and run `bash cloudshell-secrets.sh`. It creates the SecureStrings
   under `/nextshop/prod/`: the Better Auth secret and database passwords (generated), the Google client ID and secret
   (a client ID makes the secret required; a blank ID skips both) and the sign-up allowlist (required, in lowercase).
   It doesn't ask for the reset-mail sender: the stack already made `/nextshop/prod/mail-from` from `MailFromAddress`.
   Any SSM error other than "not found" stops the script, so a re-run can't overwrite a secret by mistake. Secrets
   never go through the template.
5. Copy the stack outputs into the constants at the top of `.github/workflows/deploy-app.yml`, `stack-deploy.yml` and
   `sync-host.yml`, and push to main. Leave `smoke.yml` for step 8: it runs daily and would fail until the site exists.
6. Run `sync-host`. It first checks that the instance's first-boot setup finished (its last step creates
   `/var/lib/nextshop/bootstrap-complete`). If it didn't, the run prints the end of `/var/log/nextshop-bootstrap.log`
   and stops: fix the cause, re-run the setup from Session Manager with
   `sudo bash /var/lib/cloud/instance/scripts/part-001` (safe to repeat), and run sync-host again. A good run prints
   the host report and ends with `sync complete`.
7. If the site is on the VM, empty `VPS_HOST` in `deploy-app.yml` and push it first: until then every deploy goes to
   the VM ([deploy/vps/README.md](../deploy/vps/README.md#moving-to-aws-later)). Then turn on deploys, even if step 0
   did (they were paused on 2026-11-20): `node scripts/set-repo-vars.mjs` sets `DEPLOY_ENABLED=true` on auth-service,
   storefront, checkout, account and admin. Without it their deploy runs are skipped.
8. Deploy auth-service, then checkout, account and admin. The storefront needs catalog-service and
   `CATALOG_INTERNAL_URL`, which come with the backend's B1b and B7: deploy it once both are in place
   ([docs/deploy.md](../docs/deploy.md#8-first-deploys-in-order)). When all five are green, set `PUBLIC_URL` in
   `smoke.yml` to the `PublicUrl` output and push, so the daily smoke test starts.

## Change it later

Edit `stack.yaml` on main and run the **stack-deploy** workflow. It creates a change set, prints it, and executes it
with the CloudFormation execution role, keeping the current parameter values. A new parameter needs a `Default`.

- Because stack-deploy keeps the parameter values, change a parameter with a console stack update: **CloudFormation →
  `nextshop` → Update**, keep the existing template, and edit the value. A new `MailFromAddress` changes three things
  at once: the SES identity (a new one, with a new verification link), the instance role's send permission and
  `/nextshop/prod/mail-from`. Click the new link, run sync-host, then redeploy auth-service so it gets the new sender
  ([deploy/README.md](../deploy/README.md)). A sender on your own domain also needs that domain verified in SES with
  Easy DKIM.
- The user-data runs only at the instance's first boot. Editing it later restarts the instance when the change is
  applied, never re-runs the script, and shows in the change set as a plain `Modify` on `Instance`. So host settings
  that may change live in `deploy/` and reach the host through sync-host, as the IMDS guard and Docker's wait for the
  data volume do.
- `AmiId` is pinned. Changing it or the root volume (`BlockDeviceMappings`), or switching between t4g (arm64) and t3
  (x86_64), **replaces the instance**, and the replacement fails while the data volume is still attached to the old
  one. Plan it as maintenance: take a backup, stop the instance and detach the volume first. For routine patching run
  `dnf upgrade` on the host instead.
- The data volume is snapshotted, and the bucket retained, if they're ever deleted or replaced. A failed first create
  is the exception for the bucket: it's still empty, so the rollback removes it (`RetainExceptOnCreate`).
- `nextshop-cfn-exec` outlives the stack. Once stack-deploy has run, CloudFormation acts as that role for every
  operation on the stack, deletion included, so the template keeps it (`DeletionPolicy: RetainExceptOnCreate`) instead
  of deleting it halfway through. A failed first create removes it, so a retry doesn't trip over it. Delete it in IAM by hand after the stack is gone
  ([docs/aws-cost.md](../docs/aws-cost.md#tear-it-all-down)). Never rename it: the stack runs as that role.
