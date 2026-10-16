# aws/: the CloudFormation stack

`stack.yaml` is the whole AWS side: a VPC with one public subnet (no NAT), the EC2 host with its data volume and
Elastic IP, CloudFront, seven ECR repositories, the backup/deploy bucket, SSM parameters and Run Command documents,
the SES sender, a cost budget, and the GitHub OIDC roles. It's region-agnostic; NextShop uses `ap-south-1`.

## Create it once (console)

1. In CloudShell (in the target region), look up two parameter values:
   ```sh
   aws ssm get-parameter --name /aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-arm64 --query Parameter.Value --output text
   aws ec2 describe-managed-prefix-lists --filters Name=prefix-list-name,Values=com.amazonaws.global.cloudfront.origin-facing --query 'PrefixLists[0].PrefixListId' --output text
   openssl rand -hex 32        # OriginVerifySecret
   aws iam list-open-id-connect-providers   # a token.actions.githubusercontent.com ARN here goes in ExistingGitHubOidcProviderArn
   ```
2. CloudFormation, then **Create stack**: upload `stack.yaml`, name it `nextshop`, fill in the parameters, and
   acknowledge IAM resources with custom names.
3. Click the verification links that SES sends to `MailFromAddress` and that Budgets sends to `AlertEmail`. While SES
   is in the sandbox, verify each tester's address too (SES console, Identities).
4. Upload `cloudshell-secrets.sh` to CloudShell and run `bash cloudshell-secrets.sh`. It creates the SecureStrings
   under `/nextshop/prod/` (Better Auth secret, database passwords, Google client, allowlist, MAIL_FROM). Secrets never
   go through the template.
5. Copy the stack outputs into the constants at the top of `.github/workflows/deploy-app.yml`, `stack-deploy.yml`,
   `sync-host.yml` and `smoke.yml`. Run `sync-host`, then deploy auth-service, then storefront, then the other zones.

## Change it later

Edit `stack.yaml` on main and run the **stack-deploy** workflow. It creates a change set, prints it, and executes it
with the CloudFormation execution role, keeping the current parameter values. A new parameter needs a `Default`.

- `AmiId` is pinned. Changing it, or switching between t4g (arm64) and t3 (x86_64), **replaces the instance**, and
  the replacement fails while the data volume is still attached to the old one. Plan it as maintenance: take a backup,
  stop the instance and detach the volume first. For routine patching run `dnf upgrade` on the host instead.
- The data volume is snapshotted, and the bucket retained, if they're ever deleted or replaced.
