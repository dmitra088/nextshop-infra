#!/usr/bin/env bash
# Brings the host in line with s3://<bucket>/deploy/ (the repo's deploy/ folder, uploaded by sync-host.yml):
#   1. check that the first-boot setup (the instance user-data) finished
#   2. mirror the folder to /opt/nextshop/
#   3. install the host units from systemd/ (Docker waits for the data volume; the IMDS guard) and apply the guard
#   4. render the per-container env files from SSM (render-env.sh)
#   5. start Postgres and create any missing app roles/databases (postgres/ensure.sh)
#   6. start Caddy, recreating it when the Caddyfile changed (admin is off, so it can't reload)
#   7. print the host report (report.sh)
# It never changes image tags; deploy.sh owns those. Run by the nextshop-sync SSM document, or by hand:
#   sudo /opt/nextshop/bin/sync.sh
# On a VPS (NEXTSHOP_PLATFORM=vps) step 2 is skipped: deploy/vps/push.sh copies the folder to /opt/nextshop/ over SSH
# and then runs this script.
set -euo pipefail
# shellcheck source=lib.sh
. "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/lib.sh"

file_hash() { if [ -f "$1" ]; then sha256sum "$1" | cut -d' ' -f1; fi; }

# The user-data runs once, at first boot, and its last step creates /var/lib/nextshop/bootstrap-complete. Without
# the marker the host is half set up (no data volume, Compose or cron), so stop here with the log's end rather than
# fail obscurely later.
require_bootstrap() {
  local log=/var/log/nextshop-bootstrap.log
  [ -f /var/lib/nextshop/bootstrap-complete ] && return 0
  tail -n 40 "$log" >&2 2>/dev/null || true
  if [ -f /etc/nextshop/host.env ] && grep -qx 'NEXTSHOP_PLATFORM=vps' /etc/nextshop/host.env; then
    die "the host setup didn't finish (above: the end of $log). Fix the cause and run deploy/vps/bootstrap.sh again (it's safe to repeat)"
  fi
  die "the first-boot setup didn't finish (above: the end of $log). Fix the cause, then re-run it from Session Manager with \"sudo bash /var/lib/cloud/instance/scripts/part-001\" (it's safe to repeat) and run sync-host again"
}

# install_file <source> <target>: copies when the content differs; true when it changed something. Callers use it
# before &&, where errexit doesn't apply, so failures die explicitly.
install_file() {
  [ -f "$1" ] || die "missing $1"
  cmp -s "$1" "$2" && return 1
  install -D -m 0644 "$1" "$2" || die "can't install $2"
}

# Host settings kept in this repo instead of the user-data, so changing them takes a sync, not a new instance.
install_host_units() {
  local changed=false
  install_file "$NEXTSHOP_HOME/systemd/docker-nextshop-data.conf" \
    /etc/systemd/system/docker.service.d/10-nextshop-data.conf && changed=true
  install_file "$NEXTSHOP_HOME/systemd/nextshop-imds-guard.service" \
    /etc/systemd/system/nextshop-imds-guard.service && changed=true
  if [ "$changed" = true ]; then systemctl daemon-reload; fi
  systemctl enable --quiet nextshop-imds-guard.service
  # Re-assert the rules on every sync (idempotent), before any container starts below.
  bash "$NEXTSHOP_HOME/bin/imds-guard.sh"
}

# images.env must name the registry before compose can parse the project. Tags are deploy.sh's business.
ensure_images_env() {
  [ -n "$(env_value ECR_REGISTRY "$IMAGES_ENV")" ] && return 0
  if is_vps; then
    set_env_value ECR_REGISTRY "$VPS_REGISTRY" "$IMAGES_ENV"
    log "wrote ECR_REGISTRY=$VPS_REGISTRY to $IMAGES_ENV"
    return 0
  fi
  local account
  account=$(aws sts get-caller-identity --query Account --output text)
  set_env_value ECR_REGISTRY "$account.dkr.ecr.$AWS_REGION.amazonaws.com" "$IMAGES_ENV"
  log "wrote ECR_REGISTRY to $IMAGES_ENV"
}

# Everything happens inside main, so bash has read the whole script before the S3 sync can replace this file.
main() {
  require_bootstrap
  load_host_env
  require_data_volume
  mkdir -p "$NEXTSHOP_HOME" "$NEXTSHOP_DATA/pgdata" "$NEXTSHOP_DATA/caddy/data" "$NEXTSHOP_DATA/caddy/config"
  take_lock 900

  local bucket caddy_before caddyfile=$NEXTSHOP_HOME/Caddyfile
  if is_vps; then
    # push.sh has already replaced the folder; it saved the previous Caddyfile's hash for the comparison below.
    caddyfile=$NEXTSHOP_HOME/Caddyfile.vps
    caddy_before=$(cat "$NEXTSHOP_DATA/.caddyfile.sha256" 2>/dev/null || true)
  else
    bucket=$(nextshop_bucket)
    caddy_before=$(file_hash "$caddyfile")
    log "mirroring s3://$bucket/deploy/ to $NEXTSHOP_HOME/"
    aws s3 sync "s3://$bucket/deploy/" "$NEXTSHOP_HOME/" --delete --exact-timestamps --only-show-errors
  fi
  # S3 doesn't keep file modes.
  find "$NEXTSHOP_HOME" -type f -name '*.sh' -exec chmod 0755 {} +
  install_host_units

  bash "$NEXTSHOP_HOME/bin/render-env.sh"
  ensure_images_env

  log "starting postgres"
  compose up --detach --wait --wait-timeout 180 postgres
  log "ensuring app roles and databases"
  compose exec -T postgres bash /opt/nextshop-postgres/ensure.sh

  if [ "$caddy_before" != "$(file_hash "$caddyfile")" ]; then
    log "$(basename "$caddyfile") changed: recreating caddy"
    compose up --detach --force-recreate caddy
  else
    compose up --detach caddy
  fi
  if is_vps; then file_hash "$caddyfile" >"$NEXTSHOP_DATA/.caddyfile.sha256"; fi

  docker image prune --force >/dev/null 2>&1 || true
  bash "$NEXTSHOP_HOME/bin/report.sh" || log "warning: the host report failed"
  log "sync complete"
}

main "$@"
