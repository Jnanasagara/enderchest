#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$(readlink -f "$0")")/.."
operation="${1:-enable}"
fail() { printf 'Managed updates unavailable: %s\n' "$*" >&2; exit 1; }
case "$operation" in enable|check|health|start|publish|backup|recovery-image|recovery) ;; *) fail 'Unknown local operation.';; esac
if [[ "$operation" == enable ]]; then
  [[ "${2:-}" == --accept-seven-day-policy-and-exclusive-writers ]] || fail 'Pass --accept-seven-day-policy-and-exclusive-writers after reviewing automatic updates after seven days, brief downtime, and no external database/object writers.'
  [[ -f docker/bootstrap-worker-image && -f docker/bootstrap-release.json ]] || fail 'Reviewed release tooling is missing. Install the reviewed bootstrap release descriptor and pinned worker image; continue using source mode meanwhile.'
  [[ -f docker/.bootstrap-layout.json && ! -L docker/.bootstrap-layout.json ]] || fail 'Provide locally reviewed docker/.bootstrap-layout.json for this Engine. Unknown or unreadable daemon layouts require manual updating.'
  worker="$(<docker/bootstrap-worker-image)"
else
  [[ -f docker/.managed/intent.json && -f docker/.managed/worker-image ]] || fail 'Managed adoption is incomplete. Rerun enable with the original reviewed release.'
  [[ $# -eq 1 || ( "$operation" == recovery-image || "$operation" == recovery ) && $# -eq 2 ]] || fail 'Managed helpers use the registered backup root and public settings; path/settings overrides are unsupported.'
  worker="$(<docker/.managed/worker-image)"
fi
[[ "$worker" =~ ^ghcr\.io/jnanasagara/enderchest@sha256:[a-f0-9]{64}$ ]] || fail 'Worker image must be a reviewed immutable EnderChest digest.'
context="$(docker context show)"
endpoint="$(docker context inspect "$context" --format '{{.Endpoints.docker.Host}}')"
case "$endpoint" in unix:///var/run/docker.sock|unix:///run/docker.sock) ;; *) fail 'Select the existing local Linux Engine. Remote/rootless contexts need manual updating; no context was changed.';; esac
[[ -z "${DOCKER_HOST:-}" && -z "${DOCKER_CONTEXT:-}" || "${DOCKER_CONTEXT:-$context}" == "$context" && -z "${DOCKER_HOST:-}" ]] || fail 'Environment overrides make the selected context ambiguous.'
[[ "$(docker version --format '{{.Server.Os}}')" == linux ]] || fail 'Linux containers are required.'
engine_id="$(docker info --format '{{.ID}}')"
if [[ "$operation" == enable ]]; then
  zone="${ENDER_HOST_TIMEZONE:-}"
  if [[ -z "$zone" ]]; then zone="$(timedatectl show --property=Timezone --value 2>/dev/null || true)"; fi
  if [[ -z "$zone" && -r /etc/timezone ]]; then zone="$(</etc/timezone)"; fi
  [[ -n "$zone" ]] || fail 'Set ENDER_HOST_TIMEZONE to the verified host IANA time zone.'
  compose=(docker compose --env-file docker/.env -f docker/docker-compose.yml)
  if grep -qx 'ENDER_SETUP_VERSION=1' docker/.env; then source scripts/guided-environment.sh; compose+=(-f docker/compose.install.yml); fi
  if [[ -f docker/.env.public ]]; then
    compose=(docker compose --env-file docker/.env --env-file docker/.env.public -f docker/docker-compose.yml)
    if grep -qx 'ENDER_SETUP_VERSION=1' docker/.env; then compose+=(-f docker/compose.install.yml); fi
    mode="$(sed -n 's/^PUBLIC_MODE=//p' docker/.env.public)"
    case "$mode" in domain) compose+=(-f docker/compose.production.yml);; funnel|provider) compose+=(-f docker/compose.public-app.yml);; *) fail 'Saved public mode is unsupported.';; esac
  fi
  docker pull "$worker"
  mkdir -p docker/.managed
  chmod 700 docker/.managed
  printf '%s\n' "$worker" > docker/.managed/worker-image
  # pipefail preserves a Compose render error; no secrets go into argv/logs.
  "${compose[@]}" config --format json | docker run --rm -i --network none --entrypoint node \
    --mount "type=bind,source=$PWD/docker,target=/installation,readonly" \
    --mount "type=bind,source=$PWD/docker/.managed,target=/managed" \
    --mount type=bind,source=/var/run/docker.sock,target=/var/run/docker.sock \
    -e ENDER_HOST_OS=linux -e "ENDER_HOST_INSTALL=$PWD/docker" -e "ENDER_DOCKER_CONTEXT=$context" \
    -e "ENDER_DOCKER_ENDPOINT=$endpoint" -e "ENDER_DOCKER_ID=$engine_id" -e "ENDER_HOST_TIMEZONE=$zone" \
    "$worker" --input-type=module -e '
      import fs from "node:fs"; import {bootstrap} from "./scripts/bootstrap-updater.mjs";
      let input="";for await(const c of process.stdin){input+=c;if(input.length>4194304)throw Error("Compose too large");}
      const decode=v=>typeof v==="string"?v.replaceAll("$$","$"):Array.isArray(v)?v.map(decode):v&&typeof v==="object"?Object.fromEntries(Object.entries(v).map(([k,x])=>[k,decode(x)])):v;
      try {await bootstrap({release:JSON.parse(fs.readFileSync("/installation/bootstrap-release.json","utf8")),compose:decode(JSON.parse(input)),layout:JSON.parse(fs.readFileSync("/installation/.bootstrap-layout.json","utf8")),acknowledge:"seven-day-policy-and-no-external-writers"});console.log("Managed updates enabled; original containers and verified backup retained.");}
      catch(e){console.error("Managed setup stopped: "+e.message);process.exitCode=1;}'
else
  docker run --rm --network none --entrypoint node \
    --mount "type=bind,source=$PWD/docker/.managed,target=/managed" \
    --mount type=bind,source=/var/run/docker.sock,target=/var/run/docker.sock \
    -e "ENDER_RECOVERY_JOB=${2:-}" "$worker" scripts/managed-operations.mjs "$operation"
fi
