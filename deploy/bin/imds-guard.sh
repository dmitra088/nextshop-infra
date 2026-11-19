#!/usr/bin/env bash
# Lets only auth-service reach the instance metadata service (IMDS) from a container. IMDS hands out the instance
# role's credentials, which can decrypt every /nextshop/prod secret and read the database backups. auth-service needs
# them to send mail through SES; the zones, Caddy and Postgres don't, and the zones face the internet.
#
# Container traffic to 169.254.169.254 crosses the host's FORWARD chain, which Docker runs through DOCKER-USER first.
# The host's own calls (OUTPUT: the AWS CLI in these scripts, the SSM agent) are unaffected. deploy/compose.yml pins
# auth-service to AUTH_SERVICE_IP. Idempotent: sync.sh runs it on every sync, and nextshop-imds-guard.service runs it
# just BEFORE Docker starts (iptables rules don't survive a reboot, and Docker restarts the containers before it
# reports ready). It creates DOCKER-USER itself if needed; Docker keeps an existing chain's rules and only adds its
# own jump to it.
#
# On a VPS (Oracle Cloud), 169.254.169.254 is also the VCN's DNS resolver, so port 53 stays open there. Docker 29
# forwards the containers' DNS from the host anyway (checked on the Oracle VM), but a container that asked the resolver
# directly would otherwise lose DNS, and with it Caddy's certificate renewals. The boot unit runs this without sync.sh's
# environment, so the platform is read from host.env here.
set -euo pipefail
# shellcheck source=lib.sh
. "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/lib.sh"

AUTH_SERVICE_IP=172.30.0.10
IMDS=169.254.169.254/32
CHAIN=NEXTSHOP-IMDS

main() {
  command -v iptables >/dev/null || die "iptables isn't installed"
  iptables -w -N DOCKER-USER 2>/dev/null || true

  local platform rules=("-s $AUTH_SERVICE_IP/32 -j RETURN") rule want
  platform=$(sed -n 's/^NEXTSHOP_PLATFORM=//p' /etc/nextshop/host.env 2>/dev/null | tail -n 1)
  if [ "$platform" = vps ]; then rules+=("-p udp -m udp --dport 53 -j RETURN" "-p tcp -m tcp --dport 53 -j RETURN"); fi
  rules+=("-j DROP")
  want="-N $CHAIN"
  for rule in "${rules[@]}"; do want+=$'\n'"-A $CHAIN $rule"; done
  if [ "$(iptables -w -S "$CHAIN" 2>/dev/null)" != "$want" ]; then
    iptables -w -N "$CHAIN" 2>/dev/null || true
    iptables -w -F "$CHAIN"
    for rule in "${rules[@]}"; do
      # shellcheck disable=SC2086 # each rule is a list of iptables words
      iptables -w -A "$CHAIN" $rule
    done
  fi
  iptables -w -C DOCKER-USER -d "$IMDS" -j "$CHAIN" 2>/dev/null || iptables -w -I DOCKER-USER -d "$IMDS" -j "$CHAIN"
  log "imds-guard: containers other than $AUTH_SERVICE_IP (auth-service) can't reach ${IMDS%/32}"
}

main "$@"
