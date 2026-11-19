#!/usr/bin/env bash
# VPS only (NEXTSHOP_PLATFORM=vps): loads one app image that CI streams in over SSH. deploy-app.yml runs
#   docker save <image> | gzip | ssh nextshop-ci@<host> load <app> <tag>
# and deploy/vps/nextshop-ci (the deploy key's forced command) calls
#   sudo /opt/nextshop/bin/load-image.sh <app> <tag> < image.tar.gz
#
# The image is stored as nextshop.local/nextshop/<app>:<tag>, a name built here from the validated arguments, whatever
# names the archive itself carries: skopeo copies the archive's one image into Docker under that name. So the deploy
# key can add app images but can't replace any other image on the host (postgres, caddy). The archive lands in a
# private temp file first, capped in size, and its CPU architecture must match the host's. Receiving needs no lock, so
# several apps can stream at once; handing the image to Docker takes the host lock, because Docker's image store
# can't ingest an image while another script (deploy.sh after a rollout) prunes images: the load fails with
# "lease does not exist".
set -euo pipefail
# shellcheck source=lib.sh
. "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/lib.sh"

MAX_BYTES=$((4 * 1024 * 1024 * 1024)) # uncompressed; an app image is a few hundred MB

host_arch() {
  case $(uname -m) in
    x86_64 | amd64) echo amd64 ;;
    aarch64 | arm64) echo arm64 ;;
    *) uname -m ;;
  esac
}

main() {
  local app=${1:-} tag=${2:-}
  [ -n "$app" ] && [ -n "$tag" ] || die "usage: load-image.sh <app> <tag> < image.tar.gz"
  in_list "$app" "${APPS[@]}" || die "unknown app '$app' (allowed: ${APPS[*]})"
  [[ $tag =~ ^sha-[0-9a-f]{40}$ ]] || die "invalid tag '$tag' (expected sha-<40 hex chars>)"

  load_host_env
  is_vps || die "load-image.sh is for NEXTSHOP_PLATFORM=vps hosts; an AWS host pulls from ECR"
  # A dropped SSH session must not kill this script with SIGPIPE before its EXIT trap removes the temp file.
  exec > >(tee -p -a /var/log/nextshop-deploy.log) 2>&1
  require_data_volume
  command -v skopeo >/dev/null || die "skopeo isn't installed (deploy/vps/bootstrap.sh installs it)"

  local dir tmp size arch want rc=0 ref=$VPS_REGISTRY/nextshop/$app:$tag
  dir=$NEXTSHOP_DATA/tmp
  install -d -m 0700 "$dir"
  tmp=$(mktemp "$dir/image.XXXXXX.tar")
  # shellcheck disable=SC2064 # expand now: tmp is local to main
  trap "rm -f '$tmp'" EXIT

  # head stops one byte past the cap, so an endless stream can't fill the disk (gzip then dies of SIGPIPE).
  gzip -dc | head -c "$((MAX_BYTES + 1))" >"$tmp" || rc=$?
  size=$(stat -c %s "$tmp")
  [ "$size" -le "$MAX_BYTES" ] || die "the image is larger than $((MAX_BYTES / 1024 / 1024)) MiB"
  [ "$rc" -eq 0 ] || die "the image stream isn't valid gzip (exit $rc)"
  [ "$size" -gt 0 ] || die "received an empty image stream"

  arch=$(skopeo inspect --format '{{.Architecture}}' "docker-archive:$tmp") ||
    die "the stream isn't a docker save archive with exactly one image"
  want=$(host_arch)
  [ "$arch" = "$want" ] || die "the image is built for $arch but this host is $want (set VPS_PLATFORM in deploy-app.yml)"

  take_lock 900
  skopeo copy --quiet "docker-archive:$tmp" "docker-daemon:$ref"
  log "loaded $ref ($arch, $((size / 1024 / 1024)) MiB uncompressed)"
}

main "$@"
