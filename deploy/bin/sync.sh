#!/usr/bin/env bash
# Brings the host in line with s3://<bucket>/deploy/ (the repo's deploy/ folder, uploaded by sync-host.yml):
#   1. mirror it to /opt/nextshop/
#   2. render the per-container env files from SSM (render-env.sh)
#   3. start Postgres and create any missing app roles/databases (postgres/ensure.sh)
#   4. start Caddy, recreating it when the Caddyfile changed (admin is off, so it can't reload)
# It never changes image tags; deploy.sh owns those. Run by the nextshop-sync SSM document, or by hand:
#   sudo /opt/nextshop/bin/sync.sh
set -euo pipefail
# shellcheck source=lib.sh
. "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/lib.sh"

file_hash() { if [ -f "$1" ]; then sha256sum "$1" | cut -d' ' -f1; fi; }

# images.env must name the registry before compose can parse the project. Tags are deploy.sh's business.
ensure_images_env() {
  [ -n "$(env_value ECR_REGISTRY "$IMAGES_ENV")" ] && return 0
  local account
  account=$(aws sts get-caller-identity --query Account --output text)
  set_env_value ECR_REGISTRY "$account.dkr.ecr.$AWS_REGION.amazonaws.com" "$IMAGES_ENV"
  log "wrote ECR_REGISTRY to $IMAGES_ENV"
}

# Everything happens inside main, so bash has read the whole script before the S3 sync can replace this file.
main() {
  load_host_env
  require_data_volume
  mkdir -p "$NEXTSHOP_HOME" "$NEXTSHOP_DATA/pgdata" "$NEXTSHOP_DATA/caddy/data" "$NEXTSHOP_DATA/caddy/config"
  take_lock 900

  local bucket caddy_before
  bucket=$(nextshop_bucket)
  caddy_before=$(file_hash "$NEXTSHOP_HOME/Caddyfile")
  log "mirroring s3://$bucket/deploy/ to $NEXTSHOP_HOME/"
  aws s3 sync "s3://$bucket/deploy/" "$NEXTSHOP_HOME/" --delete --exact-timestamps --only-show-errors
  # S3 doesn't keep file modes.
  find "$NEXTSHOP_HOME" -type f -name '*.sh' -exec chmod 0755 {} +

  bash "$NEXTSHOP_HOME/bin/render-env.sh"
  ensure_images_env

  log "starting postgres"
  compose up --detach --wait --wait-timeout 180 postgres
  log "ensuring app roles and databases"
  compose exec -T postgres bash /opt/nextshop-postgres/ensure.sh

  if [ "$caddy_before" != "$(file_hash "$NEXTSHOP_HOME/Caddyfile")" ]; then
    log "Caddyfile changed: recreating caddy"
    compose up --detach --force-recreate caddy
  else
    compose up --detach caddy
  fi

  docker image prune --force >/dev/null 2>&1 || true
  compose ps
  log "sync complete"
}

main "$@"
