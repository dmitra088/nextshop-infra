#!/usr/bin/env bash
# Creates or updates /etc/nextshop/secrets.env (root, 0600) on a VPS: the counterpart of aws/cloudshell-secrets.sh,
# with the same names (render-env.sh reads this file instead of SSM). Generated values are made here, on the host,
# and never shown; existing values are kept, so re-running is safe. push.sh runs it; by hand:
#
#   sudo bash /opt/nextshop/vps/secrets.sh --public-url https://140-245-254-0.sslip.io --allowlist you@example.com
#   sudo bash /opt/nextshop/vps/secrets.sh            # only generate what's missing
#
# --public-url and --allowlist replace those two values. Google sign-in: add google-client-id=... and
# google-client-secret=... lines by hand (both or neither), then run sync.sh and redeploy auth-service.
set -euo pipefail

FILE=${SECRETS_FILE:-/etc/nextshop/secrets.env}

log() { printf '%s nextshop: %s\n' "$(date -u +%FT%TZ)" "$*"; }
die() {
  printf '%s nextshop: ERROR: %s\n' "$(date -u +%FT%TZ)" "$*" >&2
  exit 1
}

declare -A VALUE=()
NAMES=()

set_value() { # set_value <name> <value>
  case $2 in *"'"* | *$'\n'*) die "$1 can't contain a single quote or a newline" ;; esac
  [ -n "${VALUE[$1]+set}" ] || NAMES+=("$1")
  VALUE[$1]=$2
}

generate() { # generate <name> <command>: only when the value is missing
  if [ -n "${VALUE[$1]:-}" ]; then return 0; fi
  set_value "$1" "$(eval "$2")"
  log "generated $1"
}

main() {
  [ "$(id -u)" -eq 0 ] || die "run as root (sudo)"
  local public_url='' allowlist=''
  while [ $# -gt 0 ]; do
    case $1 in
      --public-url) public_url=${2:-}; shift 2 ;;
      --allowlist) allowlist=${2:-}; shift 2 ;;
      *) die "usage: secrets.sh [--public-url https://<host>] [--allowlist a@example.com,b@example.com]" ;;
    esac
  done

  local line name
  if [ -f "$FILE" ]; then
    while IFS= read -r line || [ -n "$line" ]; do
      case $line in '' | '#'*) continue ;; esac
      name=${line%%=*}
      [[ $line == *=* && $name =~ ^[a-z0-9-]+$ ]] || die "$FILE has a line that isn't name=value"
      set_value "$name" "${line#*=}"
    done <"$FILE"
  fi

  if [ -n "$public_url" ]; then
    [[ $public_url =~ ^https://[a-z0-9.-]+$ ]] || die "--public-url must look like https://<host name>, lowercase"
    set_value public-url "$public_url"
  fi
  if [ -n "$allowlist" ]; then
    [[ $allowlist =~ ^[a-z0-9._%+-]+@[a-z0-9.-]+(,[a-z0-9._%+-]+@[a-z0-9.-]+)*$ ]] ||
      die "--allowlist must be comma-separated lowercase emails, without spaces"
    set_value customer-allowlist "$allowlist"
  fi
  [ -n "${VALUE[public-url]:-}" ] || die "public-url isn't set yet: pass --public-url"
  [ -n "${VALUE[customer-allowlist]:-}" ] || die "customer-allowlist isn't set yet: pass --allowlist"

  generate better-auth-secret "openssl rand -base64 48 | tr -d '\n'"
  generate postgres-password "openssl rand -hex 24"
  generate auth-db-password "openssl rand -hex 24"
  generate catalog-db-password "openssl rand -hex 24"
  generate order-db-password "openssl rand -hex 24"

  install -d -m 0755 "$(dirname "$FILE")"
  local tmp
  tmp=$(mktemp "$FILE.XXXXXX")
  chmod 0600 "$tmp"
  {
    printf '# NextShop secrets for this VPS (deploy/vps/secrets.sh); render-env.sh reads them. Keep this file private.\n'
    for name in "${NAMES[@]}"; do printf '%s=%s\n' "$name" "${VALUE[$name]}"; done
  } >"$tmp"
  mv -f "$tmp" "$FILE"
  log "wrote $FILE: ${NAMES[*]}"
}

main "$@"
