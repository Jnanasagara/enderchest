#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$(readlink -f "$0")")"
if [[ -e docker/.managed/intent.json || -e docker/.managed/in-progress ]]; then
  managed_operation=start
  if [[ "${1:-}" == --check-only ]]; then managed_operation=check; fi
  [[ $# -eq 0 || $# -eq 1 && "${1:-}" == --check-only ]] || { printf 'Managed setup uses the durable selection; legacy edit/adoption options are unavailable.\n' >&2; exit 1; }
  exec bash scripts/enable-updates.sh "$managed_operation"
fi
root="$PWD"
env_file=docker/.env
pending_env=docker/.env.pending
storage_file=docker/.setup-storage-path
pending_storage=docker/.setup-storage-path.pending
identity_file=docker/.env.storage-identity
compose=(docker compose --env-file docker/.env -f docker/docker-compose.yml -f docker/compose.install.yml)

fail() { printf 'Setup stopped: %s\n' "$*" >&2; exit 1; }

command -v docker >/dev/null || fail "Docker was not found. Install Docker Engine for Linux: https://docs.docker.com/engine/install/"
docker compose version >/dev/null 2>&1 || fail "Docker Compose v2 is missing. Install the Compose plugin: https://docs.docker.com/compose/install/linux/"
docker info --format '{{.ServerVersion}}' >/dev/null 2>&1 || fail "Docker is installed but cannot be reached. Start the Docker service, then run 'docker info'. If permission is denied, add your user to the Docker group and sign out and back in: https://docs.docker.com/engine/install/linux-postinstall/"

port_available() {
  ! (echo >/dev/tcp/127.0.0.1/"$1") >/dev/null 2>&1
}

source "$root/scripts/guided-environment.sh"

fresh_install() {
  local name containers volumes protected
  containers="$(docker ps -a --format '{{.Names}}')" || fail "Cannot inspect Docker containers; no services were started."
  while IFS= read -r name; do
    case "$name" in
      enderchest_app|enderchest_postgres|enderchest_garage) fail "An EnderChest container already exists; setup will not replace it." ;;
    esac
  done <<< "$containers"
  volumes="$(docker volume ls --format '{{.Name}}')" || fail "Cannot inspect Docker volumes; no services were started."
  protected=$'docker_enderchest_postgres_data\ndocker_enderchest_garage_meta\ndocker_enderchest_garage_data'
  if [[ "${1:-}" == effective ]]; then
    protected+=$'\n'
    protected+="$("${compose[@]}" config --format json | docker run --rm -i node:22-bookworm node -e '
      const fs = require("node:fs");
      const config = JSON.parse(fs.readFileSync(0, "utf8"));
      if (!config.volumes || !Object.keys(config.volumes).length) throw Error("Effective Docker volume configuration is missing");
      for (const volume of Object.values(config.volumes)) {
        if (!volume.name) throw Error("Effective Docker volume name is missing");
        console.log(volume.name);
      }
    ')" || fail "Cannot inspect effective Docker volumes; no services were started."
  fi
  while IFS= read -r name; do
    if [[ -n "$name" ]] && printf '%s\n' "$protected" | grep -Fxq -- "$name"; then
      fail "Existing EnderChest volume $name found; setup will not replace it."
    fi
  done <<< "$volumes"
}

storage_folder() {
  local target="$1" resume="$2" entry mount_root rest user_name volume_name
  [[ "$target" == /* && "$target" != / ]] || fail "Storage path must be an absolute Linux folder path."
  if [[ "$resume" == false && "$target" == "$root/"* ]]; then
    rest="${target#"$root/"}"
    case "${rest%%/*}" in
      public|app|site|docker|docs|migrations|scripts|tests|node_modules|.next|.git)
        fail "Choose a storage folder outside the application source and public directories." ;;
    esac
  fi
  case "$target" in
    /media/*|/run/media/*)
      if [[ "$target" == /run/media/* ]]; then mount_root=/run/media; else mount_root=/media; fi
      rest="${target#"$mount_root"/}"
      [[ "$rest" == */* ]] || fail "Choose a mounted drive folder under $mount_root/<user>/<drive>. No data was changed."
      user_name="${rest%%/*}"
      rest="${rest#*/}"
      volume_name="${rest%%/*}"
      mount_root="$mount_root/$user_name/$volume_name"
      mountpoint -q -- "$mount_root" || fail "Storage drive is not mounted at '$mount_root'. Mount it first, then rerun setup. No data was changed."
      ;;
  esac
  [[ ! -L "$target" ]] || fail "Storage folder cannot be a symbolic link."
  if [[ "$resume" == true && ( ! -d "$target" || ! -d "$target/objects" ) ]]; then
    fail "Established storage is missing or unavailable at '$target'. Mount the original drive; setup will not create replacement storage."
  fi
  if [[ -e "$target" ]]; then
    [[ -d "$target" ]] || fail "Storage path is not a folder."
    if [[ "$resume" == false ]]; then
      shopt -s nullglob dotglob
      local entries=("$target"/*)
      shopt -u nullglob dotglob
      if ((${#entries[@]} > 0)); then
        if ((${#entries[@]} != 1)) || [[ "${entries[0]}" != "$target/objects" ]] || [[ -L "$target/objects" ]] || { [[ -n "$(ls -A -- "$target/objects" 2>/dev/null)" ]] && ! storage_identity_matches "$target"; }; then
          fail "Storage folder is not empty. Choose a new or empty folder; no files were changed."
        fi
      fi
    fi
  fi
  [[ ! -L "$target/objects" ]] || fail "Objects folder cannot be a symbolic link."
  [[ ! -e "$target/objects" || -d "$target/objects" ]] || fail "Objects path is not a folder."
  if [[ "$resume" == false ]]; then mkdir -p -- "$target/objects" || fail "Cannot create the selected storage folder."; fi
}

storage_identity_matches() {
  local marker="$1/objects/.enderchest-storage-id" expected actual
  [[ -f "$identity_file" && ! -L "$identity_file" && -f "$marker" && ! -L "$marker" ]] || return 1
  expected="$(<"$identity_file")"
  actual="$(<"$marker")"
  [[ "$expected" =~ ^[a-f0-9]{32}$ && "$actual" == "$expected" ]]
}

record_storage_identity() {
  local marker="$1/objects/.enderchest-storage-id" value
  [[ ! -L "$identity_file" && ! -L "$marker" ]] || fail "Storage identity cannot be a symbolic link."
  if [[ -f "$marker" ]]; then
    value="$(<"$marker")"
    [[ "$value" =~ ^[a-f0-9]{32}$ ]] || fail "Storage identity is invalid. No data was changed."
  else
    value="$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')"
    (umask 077; set -o noclobber; printf '%s\n' "$value" > "$marker") || fail "Cannot record the storage identity."
  fi
  (umask 077; printf '%s\n' "$value" > "$identity_file") || fail "Cannot save the storage identity."
}

check_storage_mount() {
  local target="$1" output
  [[ -d "$target/objects" && ! -L "$target/objects" ]] || fail "Established storage is missing or unavailable."
  if ! output="$(docker run --rm --volume "$target/objects:/enderchest-storage:ro" node:22-bookworm node -e "require('node:fs').readdirSync('/enderchest-storage')" 2>&1)"; then
    printf 'Docker could not access the storage folder: %s/objects\n%s\n' "$target" "$output" >&2
    if [[ "$(docker info --format '{{.OperatingSystem}}' 2>/dev/null)" == *Docker\ Desktop* ]]; then
      printf 'Docker Desktop: open Settings > Resources > File Sharing, add the chosen drive or storage folder, apply the change, and wait for Docker to restart. A folder under your home directory is another option for a NEW installation.\n' >&2
    else
      printf 'Check that the drive is mounted and that the Docker daemon can read this path.\n' >&2
    fi
    fail "Storage is unchanged. Rerun bash setup.sh from this same extracted folder after fixing Docker access; do not delete Docker volumes or the storage folder."
  fi
}

check_project_mount() {
  local output
  [[ -f "$root/docker/garage.toml" ]] || fail "The installation's docker/garage.toml file is missing."
  if ! output="$(docker run --rm --volume "$root/docker/garage.toml:/enderchest-garage.toml:ro" node:22-bookworm node -e "require('node:fs').readFileSync('/enderchest-garage.toml')" 2>&1)"; then
    printf 'Docker could not access the EnderChest installation folder: %s\n%s\n' "$root" "$output" >&2
    if [[ "$(docker info --format '{{.OperatingSystem}}' 2>/dev/null)" == *Docker\ Desktop* ]]; then
      printf 'Docker Desktop: open Settings > Resources > File Sharing and add this installation folder. Keep the storage drive shared too. Apply the change and wait for Docker to restart.\n' >&2
    fi
    fail "Rerun bash setup.sh from this same folder after fixing Docker access; do not delete Docker volumes or the storage folder."
  fi
}

configure_compose() {
  compose=(docker compose --env-file "$1")
  if [[ -f docker/.env.public ]]; then compose+=(--env-file docker/.env.public); fi
  compose+=(-f docker/docker-compose.yml -f docker/compose.install.yml)
  if [[ -f docker/.env.public ]]; then
    case "$(sed -n 's/^PUBLIC_MODE=//p' docker/.env.public)" in
      funnel|provider) compose+=(-f docker/compose.public-app.yml) ;;
      domain) compose+=(-f docker/compose.production.yml) ;;
      *) fail "Unknown public connection mode. No data was changed." ;;
    esac
  fi
}

compose_storage_root() {
  "${compose[@]}" config --format json | docker run --rm -i node:22-bookworm node -e '
    const fs = require("node:fs"), path = require("node:path").posix;
    try {
      const config = JSON.parse(fs.readFileSync(0, "utf8"));
      const mount = (service, target) => {
        const entries = config.services[service].volumes.filter(value => value.target === target);
        if (entries.length !== 1 || entries[0].type !== "bind" || !path.isAbsolute(entries[0].source)) throw Error();
        // Rendered Compose configuration doubles literal dollars for re-use.
        return path.normalize(entries[0].source.replaceAll("$$", "$"));
      };
      const source = mount("garage", "/var/lib/garage/data");
      if (source !== mount("app", "/status/storage") || path.basename(source) !== "objects") throw Error();
      process.stdout.write(path.dirname(source));
    } catch {
      console.error("Effective Docker storage configuration is invalid or its app and Garage storage mounts do not match. Saved credentials were kept; correct unfinished setup with --edit-pending, or restore the installation configuration.");
      process.exit(1);
    }
  '
}

save_storage_record() {
  [[ ! -L "$1" ]] || fail "Storage record cannot be a symbolic link."
  printf '%s' "$2" > "$1"
}

wizard_web() {
  local edit="${1:-}"
  port_available 4400 || fail "Port 4400 is already in use. Close the other program using it, then rerun setup. This port is only for the local setup page."
  docker run --rm --user "$(id -u):$(id -g)" -p 127.0.0.1:4400:4400 -v "$root:/setup" -e "ENDER_HOST_ROOT=$root" -e ENDER_HOST_OS=linux -w /setup node:22-bookworm node scripts/setup-wizard.mjs web ${edit:+"$edit"} &
  local wizard_pid=$!
  trap 'kill "$wizard_pid" 2>/dev/null || true' EXIT
  local ready=false
  for ((i=0; i<180; i++)); do
    if ! kill -0 "$wizard_pid" 2>/dev/null; then break; fi
    if (echo >/dev/tcp/127.0.0.1/4400) >/dev/null 2>&1; then ready=true; break; fi
    sleep 1
  done
  [[ "$ready" == true ]] || fail "Setup page did not start. Check Docker and port 4400."
  printf 'Setup page: http://127.0.0.1:4400\n'
  if command -v xdg-open >/dev/null; then xdg-open http://127.0.0.1:4400/ >/dev/null 2>&1 || true; fi
  wait "$wizard_pid" || fail "Setup wizard did not finish."
  trap - EXIT
}

run_wizard() {
  local edit="${1:-}"
  if [[ "${setup_mode:-}" == --cli || ( "${setup_mode:-}" != --web && -z "${DISPLAY:-}" && -z "${WAYLAND_DISPLAY:-}" ) ]]; then
    [[ -t 0 ]] || fail "Run setup in an interactive terminal, or use --web with an SSH port forward."
    docker run --rm -it --user "$(id -u):$(id -g)" -v "$root:/setup" -e "ENDER_HOST_ROOT=$root" -e ENDER_HOST_OS=linux -w /setup node:22-bookworm node scripts/setup-wizard.mjs cli ${edit:+"$edit"}
  else
    wizard_web "$edit"
  fi
}

setup_mode=""
edit_pending=false
adopt_storage=false
check_only=false
for option in "$@"; do
  case "$option" in
    --cli|--web) setup_mode="$option" ;;
    --edit-pending) edit_pending=true ;;
    --adopt-storage) adopt_storage=true ;;
    --check-only) check_only=true ;;
    *) fail "Unknown setup option: $option" ;;
  esac
done
[[ "$check_only" == false || -f "$env_file" ]] || fail "Complete guided setup before checking an existing installation."

if [[ -f "$env_file" ]]; then
  if ! grep -qx 'ENDER_SETUP_VERSION=1' "$env_file"; then
    printf 'Existing manually configured EnderChest installation found. Setup made no changes.\n'
    exit 0
  fi
  configure_compose "$env_file"
  storage_root="$(compose_storage_root)" || fail "Cannot validate saved Docker storage; no services were started."
  save_storage_record "$storage_file" "$storage_root"
  storage_folder "$storage_root" true
  if [[ ! -f "$identity_file" && "$adopt_storage" == true ]]; then record_storage_identity "$storage_root"; fi
  storage_identity_matches "$storage_root" || fail "Storage identity is missing or does not match. Mount the original storage drive. For an older installation without an identity record, verify its existing objects first, then run bash setup.sh --adopt-storage once. No replacement storage was created."
  check_storage_mount "$storage_root"
  check_project_mount
else
  fresh_install
  port_available 3000 || fail "Port 3000 is already in use. Close the other app using it, then rerun setup. No EnderChest data was changed."
  if [[ ! -e "$pending_env" ]]; then
    [[ ! -e "$pending_storage" ]] || fail "Pending account configuration is missing. No credentials were reset."
    run_wizard
  elif [[ "$edit_pending" == true ]]; then
    run_wizard --edit-pending
  fi
  [[ -f "$pending_env" ]] || fail "Setup is incomplete. No existing data was changed."
  while true; do
    configure_compose "$pending_env"
    storage_root="$(compose_storage_root)" || fail "Pending Docker settings are invalid. Privately back up and remove only the unfinished .env.pending and .setup-storage-path.pending files to reenter the account. Keep final configuration and data."
    save_storage_record "$pending_storage" "$storage_root"
    if (storage_folder "$storage_root" false); then break; fi
    printf 'Correct the unfinished storage-folder choice. Your saved administrator and server secrets will be kept.\n'
    run_wizard --edit-pending
  done
  fresh_install effective
  check_storage_mount "$storage_root"
  check_project_mount
  if ! storage_identity_matches "$storage_root"; then record_storage_identity "$storage_root"; fi
  mv -- "$pending_storage" "$storage_file"
  mv -- "$pending_env" "$env_file"
fi

configure_compose "$env_file"
verified_root="$(compose_storage_root)" || fail "Cannot validate saved Docker storage; no services were started."
[[ "$verified_root" == "$storage_root" ]] || fail "Effective Docker storage changed during setup. No services were started."
if [[ "$check_only" == true ]]; then printf 'Storage identity and effective Docker storage verified.\n'; exit 0; fi

printf 'Starting EnderChest. The first build can take several minutes...\n'
mkdir -p -- "$root/backups"
"${compose[@]}" up -d --build --wait || fail "Docker could not start EnderChest. Read the error above, check free disk space and whether port 3000 is in use, then rerun setup. Existing volumes and files were not removed."
printf 'EnderChest is ready at http://localhost:3000\nUploaded file bytes: %s/objects\n' "$storage_root"
printf 'For access outside this computer, follow docs/public-access.md before sharing invitation links.\n'
