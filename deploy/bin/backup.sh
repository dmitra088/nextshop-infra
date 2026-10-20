#!/usr/bin/env bash
# Nightly Postgres backup: pg_dumpall | gzip | s3://<bucket>/backups/<YYYY-MM-DD>.sql.gz
# Installed by the instance user-data as /etc/cron.d/nextshop-backup. The dump carries DROP ... IF EXISTS
# statements, so restore.sh can replay it over a running cluster. The instance role may put objects under
# backups/ but not delete them; the bucket keeps versions and expires backups after 30 days.
set -euo pipefail
# shellcheck source=lib.sh
. "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/lib.sh"

main() {
  load_host_env
  require_data_volume
  take_lock 900 # don't dump while sync.sh is recreating postgres

  local bucket key tmp size
  bucket=$(nextshop_bucket)
  key="backups/$(date -u +%F).sql.gz"
  # Dump to a private temp file on the data volume first: streaming straight to S3 would upload a failed or truncated
  # dump as today's backup, and "restore.sh latest" would then replay it.
  tmp=$(mktemp "$NEXTSHOP_DATA/backup.XXXXXX")
  # shellcheck disable=SC2064 # expand now: tmp is local to main
  trap "rm -f '$tmp'" EXIT
  log "dumping the cluster"
  compose exec -T postgres pg_dumpall --clean --if-exists --username postgres | gzip -9 >"$tmp"
  dump_complete "$tmp" || die "the dump is incomplete; nothing was uploaded"
  log "uploading to s3://$bucket/$key"
  aws s3 cp "$tmp" "s3://$bucket/$key" --only-show-errors
  size=$(aws s3api head-object --bucket "$bucket" --key "$key" --query ContentLength --output text)
  log "backup complete: $key ($size bytes)"
}

main "$@"
