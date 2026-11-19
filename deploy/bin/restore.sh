#!/usr/bin/env bash
# Restores a backup made by backup.sh over the running cluster. From a Session Manager shell:
#   sudo /opt/nextshop/bin/restore.sh                     # list the backups
#   sudo /opt/nextshop/bin/restore.sh latest              # or a date (2026-10-16) or a key (backups/<file>.sql.gz)
#   sudo /opt/nextshop/bin/restore.sh 2026-10-16 --yes    # skip the confirmation prompt
# It stops the services that hold database connections, replays the dump (which drops and recreates the app
# databases and roles), re-applies the current role passwords with postgres/ensure.sh, then starts those services
# again. Caddy and the zones keep running. On a VPS the backups are the files in /srv/nextshop/backups/ (backup.sh),
# and a full path to a dump copied onto the host works too.
set -euo pipefail
# shellcheck source=lib.sh
. "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/lib.sh"

# Errors a --clean dump always produces when replayed by the superuser it was taken as.
EXPECTED_ERRORS='current user cannot be dropped|role "postgres" already exists'

compose_all() { compose --profile phase2 "$@"; }

main() {
  load_host_env
  require_data_volume

  local bucket='' target=${1:-} confirm=${2:-} key source
  if ! is_vps; then bucket=$(nextshop_bucket); fi
  if [ -z "$target" ]; then
    if is_vps; then
      ls -l "$BACKUP_DIR" 2>/dev/null || echo "no backups in $BACKUP_DIR yet"
      echo "usage: restore.sh latest|<YYYY-MM-DD>|<path to a .sql.gz dump> [--yes]"
    else
      aws s3 ls "s3://$bucket/backups/"
      echo "usage: restore.sh latest|<YYYY-MM-DD>|backups/<file>.sql.gz [--yes]"
    fi
    return 0
  fi
  if is_vps; then
    case $target in
      latest)
        key=$(find "$BACKUP_DIR" -maxdepth 1 -type f -name '*.sql.gz' -printf '%T@ %p\n' 2>/dev/null |
          sort -n | tail -n 1 | cut -d' ' -f2-)
        ;;
      /*) key=$target ;;
      backups/*) key=$BACKUP_DIR/${target#backups/} ;;
      *) key=$BACKUP_DIR/$target.sql.gz ;;
    esac
    [ -n "$key" ] && [ -f "$key" ] || die "no backup at ${key:-$BACKUP_DIR} (run restore.sh alone to list them)"
    source=$key
  else
    case $target in
      latest)
        # shellcheck disable=SC2016 # the backticks are a JMESPath literal (an empty list when there are no backups)
        key=$(aws s3api list-objects-v2 --bucket "$bucket" --prefix backups/ \
          --query 'sort_by(Contents || `[]`, &LastModified)[-1].Key' --output text)
        ;;
      backups/*) key=$target ;;
      *) key=backups/$target.sql.gz ;;
    esac
    [ -n "$key" ] && [ "$key" != None ] || die "no backups in s3://$bucket/backups/"
    # Without this, a missing key surfaces as a confusing 403 from the download (S3 hides absent keys).
    aws s3 ls "s3://$bucket/$key" >/dev/null || die "no backup at s3://$bucket/$key (run restore.sh alone to list them)"
    source=s3://$bucket/$key
  fi

  if [ "$confirm" != --yes ]; then
    local answer
    read -r -p "Replace the live databases with $source? Type 'restore' to continue: " answer
    [ "$answer" = restore ] || die "aborted"
  fi

  take_lock 900
  local workdir
  workdir=$(mktemp -d)
  # shellcheck disable=SC2064 # expand now: workdir is local to main
  trap "rm -rf '$workdir'" EXIT
  if is_vps; then
    cp "$key" "$workdir/dump.sql.gz"
  else
    log "downloading $source"
    aws s3 cp "$source" "$workdir/dump.sql.gz" --only-show-errors
  fi
  gzip -t "$workdir/dump.sql.gz"
  dump_complete "$workdir/dump.sql.gz" || die "$source is not a complete pg_dumpall dump; nothing was changed"

  local running=() service
  for service in auth-service catalog-service order-service; do
    if [ -n "$(compose_all ps --status running --quiet "$service" 2>/dev/null)" ]; then running+=("$service"); fi
  done
  if [ "${#running[@]}" -gt 0 ]; then
    log "stopping ${running[*]}"
    compose_all stop "${running[@]}"
  fi

  log "closing remaining client connections"
  compose exec -T postgres psql -X -q -U postgres -d postgres -v ON_ERROR_STOP=1 -c \
    "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE backend_type = 'client backend' AND pid <> pg_backend_pid()" \
    >/dev/null

  log "replaying the dump"
  gunzip -c "$workdir/dump.sql.gz" |
    compose exec -T postgres psql -X -q -U postgres -d postgres -v ON_ERROR_STOP=0 >"$workdir/replay.log" 2>&1 || true
  local unexpected
  unexpected=$(grep -E '^(psql:.*)?(ERROR|FATAL)' "$workdir/replay.log" | grep -vE "$EXPECTED_ERRORS" || true)

  log "re-applying the current role passwords"
  compose exec -T postgres bash /opt/nextshop-postgres/ensure.sh

  if [ "${#running[@]}" -gt 0 ]; then
    log "starting ${running[*]}"
    compose_all up --detach --no-deps --wait --wait-timeout 180 "${running[@]}"
  fi

  if [ -n "$unexpected" ]; then
    printf '%s\n' "$unexpected" >&2
    die "the replay reported the errors above; check the data"
  fi
  log "restore of $key complete"
}

main "$@"
