#!/usr/bin/env bash
# Deploys one app at one image tag: pull from ECR, record the tag in images.env, recreate only that container and
# wait for its healthcheck. If it doesn't become healthy, the previous tag is restored and the script exits 1.
#
#   sudo /opt/nextshop/bin/deploy.sh <app> <tag>
#
# The nextshop-deploy SSM document passes the (already validated) values as SSM_app / SSM_tag; both are re-checked.
# On a VPS (NEXTSHOP_PLATFORM=vps) nothing is pulled: CI streams the image in through bin/load-image.sh first, and
# the forced command in deploy/vps/nextshop-ci passes app and tag as arguments.
set -euo pipefail
# shellcheck source=lib.sh
. "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/lib.sh"

# Keep this image and the previous one locally (instant manual rollback); remove older tags of the same app.
prune_images() { # prune_images <repository> <keep-tag> [<keep-tag>]
  local repository=$1 keep=$2 previous=${3:-} ref tag
  while IFS= read -r ref; do
    tag=${ref##*:}
    if [ "$tag" != "$keep" ] && [ "$tag" != "$previous" ]; then
      docker image rm "$ref" >/dev/null 2>&1 || true
    fi
  done < <(docker image ls --format '{{.Repository}}:{{.Tag}}' "$repository")
  docker image prune --force >/dev/null 2>&1 || true
}

main() {
  local app=${1:-${SSM_app:-}} tag=${2:-${SSM_tag:-}}
  [ -n "$app" ] && [ -n "$tag" ] || die "usage: deploy.sh <app> <tag>"
  in_list "$app" "${APPS[@]}" || die "unknown app '$app' (allowed: ${APPS[*]})"
  [[ $tag =~ ^sha-[0-9a-f]{7,40}$ ]] || die "invalid tag '$tag' (expected sha-<7 to 40 hex chars>)"

  load_host_env
  if is_vps; then
    # Here deploy.sh is CI's SSH command. If that session goes away (a cancelled run, a lost runner), the next write
    # would kill this script with SIGPIPE after the new tag is recorded and before any rollback. tee -p keeps writing
    # the log when the pipe breaks, so the deploy always finishes or rolls back.
    exec > >(tee -p -a /var/log/nextshop-deploy.log) 2>&1
  fi
  require_data_volume
  take_lock 900

  [ -f "$IMAGES_ENV" ] || die "$IMAGES_ENV is missing; run the host sync first (bin/sync.sh)"
  local registry var previous profile=()
  registry=$(env_value ECR_REGISTRY "$IMAGES_ENV")
  [ -n "$registry" ] || die "ECR_REGISTRY is missing from $IMAGES_ENV"
  var=$(tag_var "$app")
  previous=$(env_value "$var" "$IMAGES_ENV")
  if in_list "$app" "${PHASE2_APPS[@]}"; then profile=(--profile phase2); fi
  local repository=$registry/nextshop/$app

  log "deploying $app $tag (previous: ${previous:-none})"
  if is_vps; then
    docker image inspect "$repository:$tag" >/dev/null 2>&1 ||
      die "$repository:$tag isn't on this host; CI loads it through bin/load-image.sh before deploying"
  else
    aws ecr get-login-password --region "$AWS_REGION" |
      docker login --username AWS --password-stdin "$registry" >/dev/null
    docker pull --quiet "$repository:$tag"
  fi

  set_env_value "$var" "$tag" "$IMAGES_ENV"
  if compose "${profile[@]}" up --detach --no-deps --wait --wait-timeout 180 "$app"; then
    log "$app is healthy at $tag"
    prune_images "$repository" "$tag" "$previous"
    return 0
  fi

  log "$app did not become healthy at $tag; its last log lines:"
  compose "${profile[@]}" logs --no-color --tail 80 "$app" || true
  local failed_image=$repository:$tag
  if [ -z "$previous" ]; then
    log "no earlier tag to return to; removing the $app container"
    delete_env_value "$var" "$IMAGES_ENV"
    compose "${profile[@]}" rm --stop --force "$app" || true
  elif [ "$previous" = "$tag" ]; then
    log "$tag was already the deployed tag; leaving it in place"
  else
    log "rolling $app back to $previous"
    set_env_value "$var" "$previous" "$IMAGES_ENV"
    if compose "${profile[@]}" up --detach --no-deps --wait --wait-timeout 180 "$app"; then
      log "$app is back on $previous"
    else
      log "$app is unhealthy on $previous too; check 'docker compose logs $app'"
    fi
  fi
  if [ "$previous" != "$tag" ]; then docker image rm "$failed_image" >/dev/null 2>&1 || true; fi
  exit 1
}

main "$@"
