#!/usr/bin/env bash
# Creates the NextShop production secrets as SSM SecureString parameters under /nextshop/prod/, so they never sit in
# the CloudFormation template or its state. Run it in AWS CloudShell, in the stack's region, after creating the stack:
# upload this file (Actions > Upload file), then
#
#   bash cloudshell-secrets.sh               # create what's missing; existing values are kept
#   bash cloudshell-secrets.sh --overwrite   # also offer to replace existing values, one by one
#
# Run it as a file, not pasted: the prompts would swallow pasted lines. Generated values (the Better Auth secret and
# the database passwords) are never shown, typed secrets aren't echoed, and no value is put on a command line (the
# AWS CLI reads each one from a private temp file). Afterwards run the sync-host workflow so the host picks them up.
set -euo pipefail

PREFIX=/nextshop/prod
REGION=${AWS_REGION:-${AWS_DEFAULT_REGION:-ap-south-1}}
OVERWRITE=false
case "${1:-}" in
  "") ;;
  --overwrite) OVERWRITE=true ;;
  *)
    echo "usage: bash cloudshell-secrets.sh [--overwrite]" >&2
    exit 2
    ;;
esac

TMP=$(mktemp -d)
chmod 700 "$TMP"
trap 'rm -rf "$TMP"' EXIT

# exists <name>: true when the parameter exists, false when SSM says it doesn't. Any other error (throttling, a missing
# permission, a network blip) stops the script, so a re-run can never mistake an existing secret for a missing one
# and replace it.
exists() {
  local err
  err=$(aws ssm get-parameter --region "$REGION" --name "$PREFIX/$1" --query Parameter.Name --output text 2>&1 >/dev/null) &&
    return 0
  case $err in *ParameterNotFound*) return 1 ;; esac
  echo "  can't read $PREFIX/$1: $err" >&2
  exit 1
}

# should_write <name> [<warning>]: true when the parameter is missing, or exists and --overwrite was given and the
# user confirms.
should_write() {
  local name=$1 warning=${2:-} answer
  exists "$name" || return 0
  if [ "$OVERWRITE" != true ]; then
    echo "  kept    $PREFIX/$name (already set)"
    return 1
  fi
  [ -z "$warning" ] || echo "  note: $warning"
  read -r -p "  $PREFIX/$name is already set. Replace it? [y/N] " answer
  [[ $answer == [yY]* ]]
}

put() { # put <name> <value> <description>
  local name=$1 value=$2 description=$3
  printf '%s' "$value" >"$TMP/value"
  aws ssm put-parameter --region "$REGION" --name "$PREFIX/$name" --type SecureString --overwrite \
    --description "$description" --value "file://$TMP/value" >/dev/null
  rm -f "$TMP/value"
  echo "  wrote   $PREFIX/$name"
}

valid() { # env files can't carry single quotes or newlines (see deploy/bin/render-env.sh)
  case $1 in *"'"* | *$'\n'*) echo "  values can't contain a single quote or a newline" >&2; return 1 ;; esac
}

ask() { # ask <name> <description> <prompt> [secret|plain] [required]: prompt for a value; blank skips unless required
  local name=$1 description=$2 prompt=$3 secret=${4:-} required=${5:-} value
  should_write "$name" || return 0
  while :; do
    if [ "$secret" = secret ]; then
      read -r -s -p "  $prompt: " value
      echo
    else
      read -r -p "  $prompt: " value
    fi
    if [ -z "$value" ]; then
      [ "$required" = required ] || { echo "  skipped $PREFIX/$name"; return 0; }
      echo "  required: auth-service won't start without it"
      continue
    fi
    valid "$value" && break
  done
  put "$name" "$value" "$description"
}

generate() { # generate <name> <description> <command> [<warning when replacing>]
  local name=$1 description=$2 command=$3 warning=${4:-}
  should_write "$name" "$warning" || return 0
  put "$name" "$(eval "$command")" "$description"
}

account=$(aws sts get-caller-identity --query Account --output text)
echo "NextShop secrets -> SSM $PREFIX/* in account $account, region $REGION"
read -r -p "Continue? [y/N] " answer
[[ $answer == [yY]* ]] || exit 1

echo "Generated:"
generate better-auth-secret "Better Auth signing secret" "openssl rand -base64 48 | tr -d '\n'" \
  "replacing it signs everyone out and makes stored OAuth tokens unreadable"
generate postgres-password "Postgres superuser password" "openssl rand -hex 24"
generate auth-db-password "auth_user password (auth_db)" "openssl rand -hex 24"
generate catalog-db-password "catalog_user password (catalog_db)" "openssl rand -hex 24"
generate order-db-password "order_user password (order_db)" "openssl rand -hex 24"

echo "Google sign-in (optional; a blank client ID leaves the Google button showing 'not configured'):"
ask google-client-id "Google OAuth client ID" "Google OAuth client ID"
# auth-service refuses to start with only half of the pair, so a client ID makes the secret required.
if exists google-client-id; then
  ask google-client-secret "Google OAuth client secret" "Google OAuth client secret (hidden)" secret required
else
  echo "  skipped $PREFIX/google-client-secret (no client ID)"
fi

echo "Access:"
ask customer-allowlist "Emails allowed to sign up (CUSTOMER_EMAIL_ALLOWLIST)" \
  "Comma-separated customer emails allowed to sign up, in lowercase (required)" plain required

# The reset-email sender isn't asked for: the stack creates /nextshop/prod/mail-from from its MailFromAddress.
echo "Done. Run the sync-host workflow (or the nextshop-sync document) so the host renders the new values."
