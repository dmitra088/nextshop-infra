#!/usr/bin/env bash
# Renders /srv/nextshop/env/<container>.env (mode 0600) from the SSM parameters under /nextshop/prod/: the
# SecureStrings created by aws/cloudshell-secrets.sh plus the stack's plain parameters (public-url, origin-verify).
# Each file holds only what that container needs: only auth-service sees BETTER_AUTH_SECRET and the Google secret.
# sync.sh runs this; containers pick up changed files when compose recreates them.
#
# On a VPS (NEXTSHOP_PLATFORM=vps) the same names come from /etc/nextshop/secrets.env instead (name=value lines,
# written by deploy/vps/secrets.sh), there's no origin secret or SES: Caddy gets its site address from public-url, and
# auth-service logs its emails (MAIL_TRANSPORT=console), so password-reset links appear only in its container log.
set -euo pipefail
# shellcheck source=lib.sh
. "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/lib.sh"

declare -A PARAM=()

param() { printf '%s' "${PARAM[$1]:-}"; }

require() {
  local name
  for name in "$@"; do
    [ -n "${PARAM[$name]:-}" ] ||
      die "SSM parameter /nextshop/prod/$name is missing (the stack creates public-url, origin-verify and mail-from; aws/cloudshell-secrets.sh the rest)"
  done
}

# Percent-encodes everything except RFC 3986 unreserved characters (pure bash: secrets never reach another argv).
urlencode() {
  local LC_ALL=C value=$1 out='' char i
  for ((i = 0; i < ${#value}; i++)); do
    char=${value:i:1}
    case $char in
      [a-zA-Z0-9.~_-]) out+=$char ;;
      *) printf -v char '%%%02X' "'$char"; out+=$char ;;
    esac
  done
  printf '%s' "$out"
}

database_url() { # database_url <role> <database> <password-parameter>; prints nothing without a password
  local password
  password=$(param "$3")
  [ -n "$password" ] || return 0
  printf 'postgres://%s:%s@postgres:5432/%s' "$1" "$(urlencode "$password")" "$2"
}

# write_env <name> KEY=VALUE...: keys with empty values are left out. Values are single-quoted, which compose reads
# literally (no ${...} interpolation); render-env refuses values containing a single quote or a newline.
write_env() {
  local name=$1 file tmp pair keys=()
  shift
  file=$ENV_DIR/$name.env
  tmp=$(mktemp "$file.XXXXXX")
  printf '# Rendered by render-env.sh from SSM /nextshop/prod/. Do not edit: change SSM and run the sync instead.\n' >"$tmp"
  for pair in "$@"; do
    [ -n "${pair#*=}" ] || continue
    printf "%s='%s'\n" "${pair%%=*}" "${pair#*=}" >>"$tmp"
    keys+=("${pair%%=*}")
  done
  chmod 0600 "$tmp"
  mv -f "$tmp" "$file"
  log "$name.env: ${keys[*]:-(nothing)}"
}

load_ssm() {
  local raw name value
  raw=$(aws ssm get-parameters-by-path --path /nextshop/prod/ --with-decryption \
    --query 'Parameters[].[Name,Value]' --output text)
  while IFS=$'\t' read -r name value; do
    [ -n "$name" ] || continue
    [[ $name == /nextshop/prod/* ]] || die "an SSM value under /nextshop/prod/ spans several lines; values must be one line"
    case $value in *"'"*) die "$name contains a single quote, which env files can't carry" ;; esac
    PARAM[${name#/nextshop/prod/}]=$value
  done <<<"$raw"
}

# The VPS counterpart of load_ssm: name=value lines, names as in SSM (better-auth-secret, public-url, ...).
load_secrets_file() {
  [ -f "$SECRETS_FILE" ] || die "$SECRETS_FILE is missing (run deploy/vps/secrets.sh on this host)"
  [ "$(stat -c %a "$SECRETS_FILE")" = 600 ] || die "$SECRETS_FILE must be mode 0600"
  local line name value
  while IFS= read -r line || [ -n "$line" ]; do
    case $line in '' | '#'*) continue ;; esac
    name=${line%%=*}
    value=${line#*=}
    [[ $line == *=* && $name =~ ^[a-z0-9-]+$ ]] || die "$SECRETS_FILE has a line that isn't name=value"
    case $value in *"'"*) die "$name in $SECRETS_FILE contains a single quote, which env files can't carry" ;; esac
    PARAM[$name]=$value
  done <"$SECRETS_FILE"
}

main() {
  load_host_env
  if is_vps; then load_secrets_file; else load_ssm; fi

  # auth-service refuses to start in production without an allowlist, without MAIL_FROM when it sends through SES
  # (MAIL_TRANSPORT=ses on AWS) or with half a Google client, so fail here with the clearer message.
  require better-auth-secret postgres-password auth-db-password public-url customer-allowlist
  if ! is_vps; then require origin-verify mail-from; fi
  [ "${#PARAM[better-auth-secret]}" -ge 32 ] || die "better-auth-secret must be at least 32 characters"
  [ "${PARAM[google-client-id]:+set}" = "${PARAM[google-client-secret]:+set}" ] ||
    die "set both google-client-id and google-client-secret, or neither (bash cloudshell-secrets.sh --overwrite)"
  local public_url=${PARAM[public-url]} auth_internal_url=http://auth-service:4000
  if is_vps; then
    # Caddy gets its certificate for this host name, and auth-service's cookies need https.
    [[ $public_url =~ ^https://[a-z0-9.-]+$ ]] || die "public-url must be https://<host name> on a VPS, not '$public_url'"
  else
    [[ $public_url == https://* ]] || log "warning: public-url ($public_url) is not https"
  fi

  install -d -m 0700 "$ENV_DIR"

  local mail=("MAIL_TRANSPORT=ses" "AWS_REGION=${AWS_REGION:-}")
  if is_vps; then mail=("MAIL_TRANSPORT=console"); fi
  write_env auth-service \
    "PUBLIC_URL=$public_url" \
    "BETTER_AUTH_SECRET=${PARAM[better-auth-secret]}" \
    "BETTER_AUTH_SECRETS=$(param better-auth-secrets)" \
    "DATABASE_URL=$(database_url auth_user auth_db auth-db-password)" \
    "GOOGLE_CLIENT_ID=$(param google-client-id)" \
    "GOOGLE_CLIENT_SECRET=$(param google-client-secret)" \
    "CUSTOMER_EMAIL_ALLOWLIST=$(param customer-allowlist)" \
    "MAIL_FROM=$(param mail-from)" \
    "${mail[@]}"

  local zone
  for zone in storefront checkout account admin; do
    write_env "$zone" "PUBLIC_URL=$public_url" "AUTH_INTERNAL_URL=$auth_internal_url"
  done

  write_env catalog-service \
    "PUBLIC_URL=$public_url" \
    "AUTH_INTERNAL_URL=$auth_internal_url" \
    "DATABASE_URL=$(database_url catalog_user catalog_db catalog-db-password)"
  write_env order-service \
    "PUBLIC_URL=$public_url" \
    "AUTH_INTERNAL_URL=$auth_internal_url" \
    "DATABASE_URL=$(database_url order_user order_db order-db-password)"

  write_env postgres \
    "POSTGRES_PASSWORD=${PARAM[postgres-password]}" \
    "AUTH_DB_PASSWORD=${PARAM[auth-db-password]}" \
    "CATALOG_DB_PASSWORD=$(param catalog-db-password)" \
    "ORDER_DB_PASSWORD=$(param order-db-password)"

  if is_vps; then
    write_env caddy "SITE_ADDRESS=${public_url#https://}"
  else
    write_env caddy "ORIGIN_VERIFY=${PARAM[origin-verify]}"
  fi
}

main "$@"
