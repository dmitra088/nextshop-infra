#!/usr/bin/env bash
# Prints the host's state, without secrets. sync.sh runs it at the end of every sync, so the sync-host workflow log
# shows it without opening Session Manager. By hand: sudo bash /opt/nextshop/bin/report.sh
set -uo pipefail # no -e: report as much as possible
# shellcheck source=lib.sh
. "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/lib.sh"

section() { printf '\n== %s\n' "$*"; }

# probe_imds <service>: asks the instance metadata service for a token from inside the container (bin/imds-guard.sh).
probe_imds() {
  if [ -z "$(compose ps --status running --quiet "$1" 2>/dev/null)" ]; then
    echo "$1: not running"
    return 0
  fi
  compose exec -T "$1" node -e "
    fetch('http://169.254.169.254/latest/api/token', { method: 'PUT',
      headers: { 'X-aws-ec2-metadata-token-ttl-seconds': '60' }, signal: AbortSignal.timeout(2000) })
      .then((r) => console.log('$1: IMDS reachable (HTTP ' + r.status + ')'), () => console.log('$1: IMDS blocked'))"
}

main() {
  load_host_env

  section "first-boot setup"
  if [ -f /var/lib/nextshop/bootstrap-complete ]; then
    echo "complete ($(date -u -r /var/lib/nextshop/bootstrap-complete +%FT%TZ))"
  else
    echo "NOT complete: see /var/log/nextshop-bootstrap.log"
  fi

  section "disks"
  if is_vps; then
    echo "$NEXTSHOP_DATA is on the boot disk (VPS)"
  else
    findmnt -n -o TARGET,SOURCE,FSTYPE "$NEXTSHOP_DATA" || echo "$NEXTSHOP_DATA is NOT mounted"
  fi
  df -h / "$NEXTSHOP_DATA"
  printf 'docker waits for: %s\n' "$(systemctl show docker --property RequiresMountsFor --value)"

  section "memory"
  free -m

  section "containers"
  compose --profile phase2 ps --all --format 'table {{.Service}}\t{{.State}}\t{{.Status}}\t{{.Image}}'

  section "memory per container (caps: caddy 64m, postgres 384m, auth-service 192m, zones 256m)"
  docker stats --no-stream --format 'table {{.Name}}\t{{.MemUsage}}\t{{.MemPerc}}\t{{.CPUPerc}}'
  docker ps --all --quiet --filter label=com.docker.compose.project=nextshop |
    xargs -r docker inspect --format '{{.Name}}: restarts={{.RestartCount}} oom_killed={{.State.OOMKilled}}'

  section "IMDS guard (expect: storefront blocked, auth-service reachable)"
  iptables -w -S NEXTSHOP-IMDS 2>/dev/null || echo "NEXTSHOP-IMDS chain MISSING"
  if iptables -w -C DOCKER-USER -d 169.254.169.254/32 -j NEXTSHOP-IMDS 2>/dev/null; then
    echo "DOCKER-USER sends IMDS traffic to NEXTSHOP-IMDS"
  else
    echo "DOCKER-USER jump MISSING"
  fi
  probe_imds storefront
  probe_imds auth-service

  section "latest backups"
  if is_vps; then
    find "$BACKUP_DIR" -maxdepth 1 -type f -name '*.sql.gz' -printf '%TY-%Tm-%Td %TH:%TM  %s bytes  %f\n' 2>/dev/null |
      sort | tail -n 3 | grep . || echo "none yet"
  else
    aws s3 ls "s3://$(nextshop_bucket)/backups/" 2>/dev/null | tail -n 3 || echo "none yet"
  fi
}

main "$@"
