#!/bin/sh
set -eu
build_context=$1
artifact_directory=$2
owner=$3
registry=$4
case "$owner" in *[!a-z0-9-]*|'') exit 2 ;; esac
case "$registry" in *[!a-zA-Z0-9.:-]*|'') exit 2 ;; esac
container_name="runtime-integration-$owner"
image_tag="$registry/ii/runtime-proof-$owner:proof"
completed=0
cleanup() {
  if [ "$completed" != 1 ]; then
    printf '{"confirmed":false,"preservedController":"%s"}\n' "$container_name" > "$artifact_directory/controller-cleanup.json"
    return 1
  fi
  test "$(docker inspect "$container_name" --format '{{index .Config.Labels "runtime.proof-owner"}}')" = "$owner" || return 1
  docker rm "$container_name" >/dev/null
  printf '{"confirmed":true,"imageCacheRetained":true}\n' > "$artifact_directory/controller-cleanup.json"
}
trap cleanup EXIT
trap 'exit 130' INT TERM
DOCKER_BUILDKIT=0 timeout 600 docker build --pull=false --memory=1073741824 --memory-swap=1073741824 \
  --cpu-period=100000 --cpu-quota=100000 --label "runtime.proof-owner=$owner" \
  -f "$build_context/test/live/harness/Dockerfile.runtime" -t "$image_tag" "$build_context" > "$artifact_directory/build.log" 2>&1
docker push "$image_tag" > "$artifact_directory/push.log" 2>&1
image=$(docker image inspect "$image_tag" --format '{{index .RepoDigests 0}}')
case "$image" in "$registry/ii/runtime-proof-$owner@sha256:"*) ;; *) exit 1 ;; esac
printf '{"image":"%s"}\n' "$image" > "$artifact_directory/image.json"
set +e
timeout 720 docker run --name "$container_name" --label "runtime.proof-owner=$owner" \
  --cpus=1 --memory=1073741824 --memory-swap=1073741824 --pids-limit=256 \
  --network=host --cap-add=NET_ADMIN \
  --mount type=bind,source=/var/run/docker.sock,target=/var/run/docker.sock \
  "$image" "$image" > "$artifact_directory/proof.json" 2> "$artifact_directory/proof.stderr"
status=$?
set -e
printf '{"exitCode":%s}\n' "$status" > "$artifact_directory/result.json"
# Preserve the controller's IaC state on an unconfirmed cleanup; never discard
# the only recovery evidence or report a cleaned nested deployment in that case.
if grep -q '"cleanupConfirmed":true' "$artifact_directory/proof.json"; then completed=1; fi
exit "$status"
