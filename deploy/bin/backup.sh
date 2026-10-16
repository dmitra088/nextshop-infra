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

  local bucket key size
  bucket=$(nextshop_bucket)
  key="backups/$(date -u +%F).sql.gz"
  log "backing up to s3://$bucket/$key"
  compose exec -T postgres pg_dumpall --clean --if-exists --username postgres |
    gzip -9 |
    aws s3 cp - "s3://$bucket/$key" --only-show-errors
  size=$(aws s3api head-object --bucket "$bucket" --key "$key" --query ContentLength --output text)
  log "backup complete: $key ($size bytes)"
}

main "$@"
