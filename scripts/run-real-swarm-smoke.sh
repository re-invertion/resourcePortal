#!/usr/bin/env bash
set -euo pipefail

if grep -RInE "/rp/volumes|/rp/secrets|/mnt/resourceportal-storage|CephFS Volume provisioning|device=:/rp" \
  .env.example packages/resourceportal-api/src packages/resourceportal-api/scripts \
  --exclude='migration.sql' --exclude-dir=node_modules; then
  echo "Legacy active storage path detected" >&2
  exit 1
fi

bash scripts/validate-swarm-ci.sh
bash scripts/run-terminal-encrypted-swarm-smoke.sh

test -d "${RESOURCE_VOLUME_RUNTIME_ROOT:-/mnt/resourceportal/volumes}"
NODE_ID="$(docker info --format '{{.Swarm.NodeID}}')"
test "$(docker node inspect "$NODE_ID" --format '{{index .Spec.Labels "rp.node.storage"}}')" = true
test "$(docker node inspect "$NODE_ID" --format '{{index .Spec.Labels "resourceportal.storage.volumes"}}')" = true

GPU_SCHEMA_STACK="rp-gpu-schema-${GITHUB_RUN_ID:-local}-${GITHUB_RUN_ATTEMPT:-0}-${BASHPID}"
GPU_SCHEMA_FILE="$(mktemp)"
GPU_SCHEMA_SERVICE="${GPU_SCHEMA_STACK}_gpu_schema"
GPU_SCHEMA_NETWORK="rp-appgroup-00000000-0000-4000-8000-000000000001"
cleanup_gpu_schema() {
  docker stack rm "$GPU_SCHEMA_STACK" >/dev/null 2>&1 || true
  for _ in $(seq 1 30); do
    if ! docker service inspect "$GPU_SCHEMA_SERVICE" >/dev/null 2>&1; then
      break
    fi
    sleep 1
  done
  docker network rm "$GPU_SCHEMA_NETWORK" >/dev/null 2>&1 || true
  rm -f "$GPU_SCHEMA_FILE"
}
trap cleanup_gpu_schema EXIT
if docker network inspect "$GPU_SCHEMA_NETWORK" >/dev/null 2>&1; then
  echo "GPU schema fixture network unexpectedly exists before validation" >&2
  exit 1
fi
docker network create --driver overlay "$GPU_SCHEMA_NETWORK" >/dev/null
RP_GPU_SCHEMA_NODE_ID="$NODE_ID" \
  npm --workspace @resource-portal/api exec -- \
  ts-node --files scripts/render-nvidia-gpu-stack-fixture.ts >"$GPU_SCHEMA_FILE"
docker stack config --compose-file "$GPU_SCHEMA_FILE" >/dev/null
if grep -qE "generic_resources|named_resource_spec|discrete_resource_spec" "$GPU_SCHEMA_FILE"; then
  echo "Generated GPU stack unexpectedly reserves a whole GPU through Swarm generic resources" >&2
  exit 1
fi
docker stack deploy --resolve-image never --compose-file "$GPU_SCHEMA_FILE" "$GPU_SCHEMA_STACK" >/dev/null
gpu_resources="$(docker service inspect "$GPU_SCHEMA_SERVICE" --format '{{json .Spec.TaskTemplate.Resources}}')"
gpu_environment="$(docker service inspect "$GPU_SCHEMA_SERVICE" --format '{{json .Spec.TaskTemplate.ContainerSpec.Env}}')"
gpu_constraints="$(docker service inspect "$GPU_SCHEMA_SERVICE" --format '{{json .Spec.TaskTemplate.Placement.Constraints}}')"
jq -e '(.Reservations.GenericResources // []) | length == 0' <<<"$gpu_resources" >/dev/null
grep -F -q 'NVIDIA_VISIBLE_DEVICES=GPU-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' <<<"$gpu_environment"
grep -F -q "node.id == $NODE_ID" <<<"$gpu_constraints"
docker stack rm "$GPU_SCHEMA_STACK" >/dev/null
for _ in $(seq 1 30); do
  if ! docker service inspect "$GPU_SCHEMA_SERVICE" >/dev/null 2>&1; then
    break
  fi
  sleep 1
done
if docker service inspect "$GPU_SCHEMA_SERVICE" >/dev/null 2>&1; then
  echo "GPU schema validation service did not clean up" >&2
  exit 1
fi
docker network rm "$GPU_SCHEMA_NETWORK" >/dev/null
rm -f "$GPU_SCHEMA_FILE"
trap - EXIT

npm --workspace @resource-portal/api run smoke:stage14-storage-backend
npm --workspace @resource-portal/api run smoke:stage13-platform-infrastructure
npm --workspace @resource-portal/api run smoke:stage15-capacity
npm --workspace @resource-portal/api run smoke:stage16-operations
npm --workspace @resource-portal/api run smoke:stage11-quota-concurrency
npm run api:smoke:deploy
npm --workspace @resource-portal/api run smoke:stage9-ingress
npm --workspace @resource-portal/api run smoke:volume-lifecycle
