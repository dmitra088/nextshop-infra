#!/usr/bin/env bash
# One-time setup of a VPS host (Ubuntu 24.04, amd64 or arm64; tested on an Oracle Cloud VM). push.sh copies deploy/
# to /opt/nextshop/ and runs this as root; it's safe to run again. It installs Docker Engine, the Compose plugin and
# skopeo, opens 80/tcp and 443/tcp in the host firewall, creates the /srv/nextshop layout, marks the host as a VPS
# (/etc/nextshop/host.env), schedules the nightly backup, and creates the nextshop-ci user, whose SSH key (the
# VPS_SSH_KEY secret of the app repos) can only run deploy/vps/nextshop-ci: load an app image, or deploy one.
#
#   sudo bash /opt/nextshop/vps/bootstrap.sh --ci-key 'ssh-ed25519 AAAA... nextshop-ci'
set -euo pipefail

LOG=/var/log/nextshop-bootstrap.log
MARKER=/var/lib/nextshop/bootstrap-complete
HOME_DIR=$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/.." && pwd)

log() { printf '%s nextshop: %s\n' "$(date -u +%FT%TZ)" "$*"; }
die() {
  printf '%s nextshop: ERROR: %s\n' "$(date -u +%FT%TZ)" "$*" >&2
  exit 1
}

# OCI's Ubuntu images end the INPUT chain with a REJECT and restore it at boot from /etc/iptables/rules.v4. Insert the
# web ports before that REJECT, live and in the saved file. The file is edited rather than re-saved, so Docker's own
# rules are never written into it.
open_port() {
  local port=$1 rule reject
  rule=(-p tcp -m state --state NEW -m tcp --dport "$port" -j ACCEPT)
  if ! iptables -w -C INPUT "${rule[@]}" 2>/dev/null; then
    reject=$(iptables -w -L INPUT --line-numbers -n | awk '$2 == "REJECT" { print $1; exit }')
    if [ -n "$reject" ]; then iptables -w -I INPUT "$reject" "${rule[@]}"; else iptables -w -A INPUT "${rule[@]}"; fi
    log "opened $port/tcp"
  fi
  local saved=/etc/iptables/rules.v4 line="-A INPUT ${rule[*]}"
  if [ -f "$saved" ] && ! grep -qxF -- "$line" "$saved"; then
    if grep -q '^-A INPUT -j REJECT' "$saved"; then
      awk -v add="$line" '!done && /^-A INPUT -j REJECT/ { print add; done = 1 } { print }' "$saved" >"$saved.tmp"
    else
      awk -v add="$line" '!done && /^COMMIT/ { print add; done = 1 } { print }' "$saved" >"$saved.tmp"
    fi
    chmod --reference="$saved" "$saved.tmp"
    mv -f "$saved.tmp" "$saved"
  fi
}

install_docker() {
  if command -v docker >/dev/null && docker compose version >/dev/null 2>&1; then
    log "docker already installed: $(docker --version)"
    return 0
  fi
  log "installing Docker Engine and the Compose plugin from download.docker.com"
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
  chmod a+r /etc/apt/keyrings/docker.asc
  # shellcheck source=/dev/null
  . /etc/os-release
  cat >/etc/apt/sources.list.d/docker.sources <<EOF
Types: deb
URIs: https://download.docker.com/linux/ubuntu
Suites: ${UBUNTU_CODENAME:-$VERSION_CODENAME}
Components: stable
Architectures: $(dpkg --print-architecture)
Signed-By: /etc/apt/keyrings/docker.asc
EOF
  apt-get update -q
  DEBIAN_FRONTEND=noninteractive apt-get install -y -q \
    docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
  systemctl enable --now docker
}

create_ci_user() {
  local key=$1
  [[ $key =~ ^ssh-ed25519\ [A-Za-z0-9+/=]+(\ [^\"]*)?$ ]] || die "--ci-key must be one ssh-ed25519 public key line"
  if ! id nextshop-ci >/dev/null 2>&1; then
    useradd --system --create-home --shell /bin/bash nextshop-ci
    log "created user nextshop-ci"
  fi
  passwd -l nextshop-ci >/dev/null
  install -m 0755 "$HOME_DIR/vps/nextshop-ci" /usr/local/bin/nextshop-ci
  install -d -m 0700 -o nextshop-ci -g nextshop-ci /home/nextshop-ci/.ssh
  # restrict: no shell, pty, forwarding or agent; command=: whatever CI asks for, nextshop-ci decides.
  printf 'restrict,command="/usr/local/bin/nextshop-ci" %s\n' "$key" >/home/nextshop-ci/.ssh/authorized_keys
  chown nextshop-ci:nextshop-ci /home/nextshop-ci/.ssh/authorized_keys
  chmod 0600 /home/nextshop-ci/.ssh/authorized_keys
  local sudoers=/etc/sudoers.d/nextshop-ci
  printf '%s\n' \
    '# deploy/vps/bootstrap.sh: the deploy key may load and deploy app images, nothing else. Both scripts validate' \
    '# their arguments; /opt/nextshop is root-owned.' \
    'Defaults:nextshop-ci !requiretty' \
    'nextshop-ci ALL=(root) NOPASSWD: /opt/nextshop/bin/load-image.sh, /opt/nextshop/bin/deploy.sh' >"$sudoers.tmp"
  chmod 0440 "$sudoers.tmp"
  visudo -cf "$sudoers.tmp" >/dev/null || die "the sudoers entry doesn't validate"
  mv -f "$sudoers.tmp" "$sudoers"
}

main() {
  [ "$(id -u)" -eq 0 ] || die "run as root (sudo)"
  local ci_key=''
  while [ $# -gt 0 ]; do
    case $1 in
      --ci-key) ci_key=${2:-}; shift 2 ;;
      *) die "usage: bootstrap.sh --ci-key '<ssh-ed25519 public key>'" ;;
    esac
  done
  [ -n "$ci_key" ] || die "usage: bootstrap.sh --ci-key '<ssh-ed25519 public key>'"
  # shellcheck source=/dev/null
  . /etc/os-release
  [ "${ID:-}" = ubuntu ] || die "this script is for Ubuntu (found ${PRETTY_NAME:-unknown})"

  log "bootstrap of $(hostname) ($(uname -m), $PRETTY_NAME)"
  log "installing base packages"
  apt-get update -q
  DEBIAN_FRONTEND=noninteractive apt-get install -y -q ca-certificates curl cron gzip python3 rsync skopeo iptables

  # The firewall first, so the saved rules never contain Docker's.
  open_port 80
  open_port 443
  install_docker

  log "creating the host layout"
  install -d -m 0755 /etc/nextshop /var/lib/nextshop /srv/nextshop /srv/nextshop/caddy
  install -d -m 0700 /srv/nextshop/env /srv/nextshop/backups /srv/nextshop/tmp
  install -d -m 0755 /srv/nextshop/caddy/data /srv/nextshop/caddy/config /srv/nextshop/pgdata
  printf '# deploy/vps/bootstrap.sh: this host is a single VPS (see deploy/bin/lib.sh).\nNEXTSHOP_PLATFORM=vps\n' \
    >/etc/nextshop/host.env
  chmod 0644 /etc/nextshop/host.env

  log "scheduling the nightly backup (20:30 UTC = 02:00 IST)"
  printf '%s\n' \
    'SHELL=/bin/bash' \
    'PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin' \
    '30 20 * * * root /opt/nextshop/bin/backup.sh >>/var/log/nextshop-backup.log 2>&1' >/etc/cron.d/nextshop-backup
  chmod 0644 /etc/cron.d/nextshop-backup
  printf '%s\n' '/var/log/nextshop-backup.log /var/log/nextshop-deploy.log {' '  monthly' '  rotate 6' '  compress' \
    '  missingok' '  notifempty' '}' >/etc/logrotate.d/nextshop-backup

  create_ci_user "$ci_key"

  date -u +%FT%TZ >"$MARKER"
  log "nextshop bootstrap complete"
}

main "$@" 2>&1 | tee -a "$LOG"
exit "${PIPESTATUS[0]}"
