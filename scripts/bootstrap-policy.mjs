import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { join, posix, win32 } from "node:path";
import { IMAGE_REFERENCE } from "../updater/docker.mjs";
import { requireMount, STORAGE_ID } from "../updater/engine-registration.mjs";
import { validateConfig } from "../updater/state.mjs";

export const paths = {
  requests: "/var/lib/enderchest/requests", journal: "/var/lib/enderchest/journal",
  status: "/var/lib/enderchest/status", selection: "/var/lib/enderchest/selection",
  gateway: "/var/lib/enderchest/gateway", secret: "/run/secrets/enderchest-gateway-control",
  storage: "/status/storage", backups: "/status/backups", private: "/etc/enderchest-updater",
};
export const controllerPaths = { requests: paths.requests, journal: paths.journal, status: paths.status };

export function validateBootstrapRelease(release) {
  if (release?.format !== 1 || new Set([release.app, release.worker, release.gateway]).size !== 3
    || ![release.app, release.worker, release.gateway].every(value => typeof value === "string" && IMAGE_REFERENCE.test(value))) {
    throw new Error("A reviewed bootstrap release with three immutable EnderChest images is required");
  }
  if (!Array.isArray(release.migrations) || !release.migrations.length || release.migrations.length>256
    || release.migrations.some((m,i,a)=>!/^\d{3}_[a-z0-9_]+\.sql$/.test(m?.name) || !/^[a-f0-9]{64}$/.test(m?.sha256)
      || i>0 && a[i-1].name>=m.name)) throw new Error("Reviewed ordered migration inventory is required");
  validateConfig({ format: 1, installationId: "30000000-0000-4000-8000-000000000003",
    updaterVersion: "1.0.0", platform: "linux/amd64", trustedKeys: release.trustedKeys,
    currentVersion: release.version, source: release.source, paths: controllerPaths, backupDirectory: paths.backups });
  return release;
}

export function validateEndpoint(os, endpoint, serverOS) {
  const local = os === "windows" ? /^npipe:\/\/\/\/\.\/pipe\/(?:docker_engine|dockerDesktopLinuxEngine)$/i.test(endpoint)
    : os === "linux" && ["unix:///run/docker.sock", "unix:///var/run/docker.sock"].includes(endpoint);
  if (!local || serverOS !== "linux") throw new Error("Managed updating requires the selected local Linux container Engine");
}

export function sameHostPath(os, a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const path = os === "windows" ? win32 : posix;
  if (!path.isAbsolute(a) || !path.isAbsolute(b)) return false;
  return os === "windows" ? path.normalize(a).toLowerCase() === path.normalize(b).toLowerCase()
    : path.normalize(a) === path.normalize(b);
}

export async function verifyStorageIdentity(objects, expected) {
  if (!STORAGE_ID.test(expected) || await realpath(objects) !== objects) throw new Error("Original object storage is unavailable");
  const file = await open(join(objects, ".enderchest-storage-id"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const s = await file.stat();
    if (!s.isFile() || s.size > 36 || (await file.readFile("utf8")).replace(/\r?\n$/, "") !== expected) {
      throw new Error("Original object storage identity does not match");
    }
  } finally { await file.close(); }
}

export function verifyGatewayMounts(gateway, worker) {
  const state = requireMount(gateway, paths.gateway, true);
  const status = requireMount(gateway, paths.status, false);
  const secret = requireMount(gateway, paths.secret, false);
  if (gateway.Mounts.length !== 3 || state.Type !== "volume" || secret.Type !== "bind"
    || secret.Source !== requireMount(worker, paths.secret, false).Source
    || status.Source !== requireMount(worker, paths.status, true).Source
    || worker.Mounts.some(mount => mount.Source === state.Source)
    || new Set([state.Source, status.Source, secret.Source, requireMount(worker, paths.journal, true).Source]).size !== 4) {
    throw new Error("Gateway control, status and private state mounts must match their protected sources");
  }
}
