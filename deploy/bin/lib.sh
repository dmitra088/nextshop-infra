# shellcheck shell=bash disable=SC2034 # the variables below are used by the scripts that source this file
# Shared helpers for the NextShop host scripts. Sourced by the other bin/*.sh scripts, never run on its own.
#
# Host layout:
#   /opt/nextshop/              copy of the repo's deploy/ folder (sync.sh mirrors s3://<bucket>/deploy/ here)
#   /srv/nextshop/              the data volume: pgdata/, caddy/, env/ (0700), images.env, .deploy.lock
#   /etc/nextshop/host.env      AWS_REGION, NEXTSHOP_BUCKET (written by the instance user-data)

NEXTSHOP_HOME=${NEXTSHOP_HOME:-/opt/nextshop}
NEXTSHOP_DATA=${NEXTSHOP_DATA:-/srv/nextshop}
IMAGES_ENV=$NEXTSHOP_DATA/images.env
ENV_DIR=$NEXTSHOP_DATA/env
LOCK_FILE=$NEXTSHOP_DATA/.deploy.lock
APPS=(storefront checkout account admin auth-service catalog-service order-service)
PHASE2_APPS=(catalog-service order-service)

# SSM Run Command starts scripts without HOME; docker login and the AWS CLI need one.
export HOME=${HOME:-/root}

log() { printf '%s nextshop: %s\n' "$(date -u +%FT%TZ)" "$*"; }
die() {
  printf '%s nextshop: ERROR: %s\n' "$(date -u +%FT%TZ)" "$*" >&2
  exit 1
}

in_list() { # in_list <word> <list...>
  local word=$1 item
  shift
  for item in "$@"; do [ "$item" = "$word" ] && return 0; done
  return 1
}

# AWS_REGION and NEXTSHOP_BUCKET from /etc/nextshop/host.env; the region falls back to instance metadata (IMDSv2).
load_host_env() {
  if [ -r /etc/nextshop/host.env ]; then
    set -a
    # shellcheck source=/dev/null
    . /etc/nextshop/host.env
    set +a
  fi
  if [ -z "${AWS_REGION:-}" ]; then
    local token
    token=$(curl -fsS -m 2 -X PUT -H 'X-aws-ec2-metadata-token-ttl-seconds: 60' \
      http://169.254.169.254/latest/api/token) || die "AWS_REGION is unset and instance metadata is unreachable"
    AWS_REGION=$(curl -fsS -m 2 -H "X-aws-ec2-metadata-token: $token" \
      http://169.254.169.254/latest/meta-data/placement/region)
  fi
  export AWS_REGION AWS_DEFAULT_REGION=$AWS_REGION
}

# The data volume is mounted with nofail; without this check a failed mount would put a fresh database on the
# root disk.
require_data_volume() {
  if [ "${NEXTSHOP_ALLOW_UNMOUNTED:-}" != 1 ] && ! mountpoint -q "$NEXTSHOP_DATA"; then
    die "$NEXTSHOP_DATA is not a mounted volume (check /etc/fstab and the EBS attachment)"
  fi
}

nextshop_bucket() {
  if [ -n "${NEXTSHOP_BUCKET:-}" ]; then
    printf '%s\n' "$NEXTSHOP_BUCKET"
  else
    aws ssm get-parameter --name /nextshop/prod/bucket --query Parameter.Value --output text
  fi
}

compose() {
  docker compose --project-name nextshop --project-directory "$NEXTSHOP_HOME" \
    --file "$NEXTSHOP_HOME/compose.yml" --env-file "$IMAGES_ENV" "$@"
}

# One host-wide lock shared by deploy.sh, sync.sh, backup.sh and restore.sh. The fd stays open until the script exits.
take_lock() {
  exec 9>"$LOCK_FILE"
  flock -w "${1:-900}" 9 || die "timed out waiting for $LOCK_FILE"
}

# dump_complete <file.sql.gz>: true when the gzipped dump ends with the comment pg_dumpall writes last. A dump cut
# short (a crash, a full disk, a killed container) lacks it; backup.sh won't upload such a dump and restore.sh won't
# replay one. (grep without -q reads to the end, so pipefail can't see a SIGPIPE.)
dump_complete() {
  gzip -dc "$1" 2>/dev/null | tail -n 5 | grep -F 'PostgreSQL database cluster dump complete' >/dev/null
}

# storefront -> STOREFRONT_TAG, auth-service -> AUTH_SERVICE_TAG
tag_var() {
  local name=${1^^}
  printf '%s_TAG\n' "${name//-/_}"
}

# KEY=VALUE files (images.env): read, set or delete one key. Writes go to a temp file that is renamed over the
# original, so readers never see a half-written file.
env_value() { # env_value <key> <file>
  [ -f "$2" ] || return 0
  awk -F= -v k="$1" '$1 == k { v = substr($0, length(k) + 2) } END { if (v != "") print v }' "$2"
}

set_env_value() { # set_env_value <key> <value> <file>
  local key=$1 value=$2 file=$3 tmp
  tmp=$(mktemp "$file.XXXXXX")
  if [ -f "$file" ]; then
    awk -F= -v k="$key" -v v="$value" '
      $1 == k { if (!done) print k "=" v; done = 1; next }
      { print }
      END { if (!done) print k "=" v }' "$file" >"$tmp"
  else
    printf '%s=%s\n' "$key" "$value" >"$tmp"
  fi
  chmod 0644 "$tmp"
  mv -f "$tmp" "$file"
}

delete_env_value() { # delete_env_value <key> <file>
  local key=$1 file=$2 tmp
  [ -f "$file" ] || return 0
  tmp=$(mktemp "$file.XXXXXX")
  awk -F= -v k="$key" '$1 != k' "$file" >"$tmp"
  chmod 0644 "$tmp"
  mv -f "$tmp" "$file"
}
