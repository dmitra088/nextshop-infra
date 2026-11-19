#!/usr/bin/env bash
# Copies the repo's deploy/ folder to a VPS and syncs the host. Run it from your PC (Git Bash, or any bash with ssh
# and tar), in the workspace root:
#
#   export NEXTSHOP_VPS=ubuntu@140.245.254.0        # the VM's admin login (Ubuntu images: ubuntu)
#   deploy/vps/push.sh                               # copy deploy/ and run bin/sync.sh
#   deploy/vps/push.sh --bootstrap --ci-key ~/.ssh/nextshop_ci.pub \
#     --public-url https://140-245-254-0.sslip.io --allowlist you@example.com    # the first time (safe to repeat)
#
# NEXTSHOP_VPS_KEY picks the SSH key (default ~/.ssh/nextshop_oracle). /opt/nextshop/ is brought in line with deploy/
# (rsync --delete, in place) and owned by root; the data in /srv/nextshop/ and /etc/nextshop/ is only touched by the
# scripts it runs (bootstrap.sh, secrets.sh, sync.sh). This is the VPS counterpart of the sync-host workflow.
set -euo pipefail

usage() {
  echo "usage: NEXTSHOP_VPS=user@host deploy/vps/push.sh [--bootstrap --ci-key <file.pub>] [--public-url <url>] [--allowlist <emails>]" >&2
  exit 2
}

root=$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/../.." && pwd)
host=${NEXTSHOP_VPS:-}
[ -n "$host" ] || usage
key=${NEXTSHOP_VPS_KEY:-$HOME/.ssh/nextshop_oracle}
ssh_cmd=(ssh -i "$key" -o BatchMode=yes -o ConnectTimeout=20 "$host")

bootstrap=false ci_key_file='' public_url='' allowlist=''
while [ $# -gt 0 ]; do
  case $1 in
    --bootstrap) bootstrap=true; shift ;;
    --ci-key) ci_key_file=${2:-}; shift 2 ;;
    --public-url) public_url=${2:-}; shift 2 ;;
    --allowlist) allowlist=${2:-}; shift 2 ;;
    *) usage ;;
  esac
done
if [ "$bootstrap" = true ] && [ ! -r "$ci_key_file" ]; then
  echo "push.sh: --bootstrap needs --ci-key <the deploy key's .pub file>" >&2
  exit 2
fi

echo "push.sh: copying deploy/ to $host"
tar -C "$root/deploy" -czf - . | "${ssh_cmd[@]}" 'umask 077; cat >/tmp/nextshop-deploy.tgz'
"${ssh_cmd[@]}" 'sudo bash -s' <<'REMOTE'
set -euo pipefail
new=/opt/nextshop.new
rm -rf "$new"
install -d -m 0755 "$new" /opt/nextshop
tar --no-same-owner -xzf /tmp/nextshop-deploy.tgz -C "$new"
rm -f /tmp/nextshop-deploy.tgz
chown -R root:root "$new"
chmod -R go-w "$new"
find "$new" -type f -name '*.sh' -exec chmod 0755 {} +
chmod 0755 "$new/vps/nextshop-ci"
# Update in place, never swap the folder: running containers bind-mount folders from it (postgres/), and a swapped
# folder would leave them looking at the deleted one. --checksum leaves unchanged files (and their inodes) alone.
command -v rsync >/dev/null || { apt-get update -q && DEBIAN_FRONTEND=noninteractive apt-get install -y -q rsync; }
rsync -a --delete --checksum "$new/" /opt/nextshop/
rm -rf "$new"
# Keep the deploy key's forced command in step with the repo once bootstrap.sh has installed it.
if [ -f /usr/local/bin/nextshop-ci ]; then install -m 0755 /opt/nextshop/vps/nextshop-ci /usr/local/bin/nextshop-ci; fi
echo "push.sh: /opt/nextshop updated"
REMOTE

if [ "$bootstrap" = true ]; then
  "${ssh_cmd[@]}" "sudo bash /opt/nextshop/vps/bootstrap.sh --ci-key $(printf '%q' "$(head -n 1 "$ci_key_file")")"
fi
if [ "$bootstrap" = true ] || [ -n "$public_url" ] || [ -n "$allowlist" ]; then
  remote="sudo bash /opt/nextshop/vps/secrets.sh"
  [ -z "$public_url" ] || remote+=" --public-url $(printf '%q' "$public_url")"
  [ -z "$allowlist" ] || remote+=" --allowlist $(printf '%q' "$allowlist")"
  "${ssh_cmd[@]}" "$remote"
fi
"${ssh_cmd[@]}" 'sudo /opt/nextshop/bin/sync.sh'
