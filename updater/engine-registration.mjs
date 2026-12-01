import { createHash } from "node:crypto";
import { isAbsolute, posix, resolve, sep } from "node:path";
import { CONTAINER_ID, IMAGE_ID, IMAGE_REFERENCE } from "./docker.mjs";

export const INSTALLATION_LABEL = "io.enderchest.installation";
export const JOB_LABEL = "io.enderchest.update-job";
export const ROLES = ["app", "cleanup", "postgres", "garage", "gateway", "worker"];
export const CONFIG_NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/;
const NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
const HASH = /^[0-9a-f]{64}$/;
const ENDPOINT_KEYS = ["IPAMConfig", "Links", "Aliases", "DriverOpts", "GwPriority"];
const CHANGING_LABELS = ["com.docker.compose.image", "com.docker.compose.config-hash", JOB_LABEL];

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
}

function runtimeConfig(container) {
  const { Config, Id } = container;
  const config = { ...Config };
  delete config.Image;
  if (!config.Hostname || config.Hostname === Id.slice(0, 12)) delete config.Hostname;
  return config;
}

function endpoints(container) {
  return Object.fromEntries(Object.entries(container.NetworkSettings.Networks).map(([name, endpoint]) => [
    name, Object.fromEntries(ENDPOINT_KEYS.filter(key => endpoint[key] != null)
      .map(key => [key, endpoint[key]])),
  ]));
}

export function containerFingerprint(container, { networkIds = {} } = {}) {
  const config = runtimeConfig(container);
  config.Labels = { ...config.Labels };
  for (const label of CHANGING_LABELS) delete config.Labels[label];
  if (config.Env) config.Env = [...config.Env].sort();
  // Docker has not assigned a NetworkID to a newly created endpoint. Its
  // saved network and aliases still participate in the fingerprint; once
  // attached, the reported immutable ID must match registration.
  const topology = Object.fromEntries(Object.entries(container.NetworkSettings.Networks)
    .map(([name, endpoint]) => [name, endpoint.NetworkID
      || (container.State?.Status === "created" ? networkIds[name] : undefined)]));
  const host = { ...container.HostConfig, OomKillDisable: container.HostConfig.OomKillDisable ?? false };
  const mounts = [...container.Mounts].sort((a, b) => a.Destination.localeCompare(b.Destination));
  return createHash("sha256").update(JSON.stringify(canonical({
    config, host, mounts, endpoints: endpoints(container), topology,
  }))).digest("hex");
}

export function replacementSpec(container, image, jobId) {
  const config = runtimeConfig(container);
  if (jobId) config.Labels = { ...config.Labels, [JOB_LABEL]: jobId };
  return {
    ...config, Image: image,
    HostConfig: container.HostConfig,
    NetworkingConfig: { EndpointsConfig: endpoints(container) },
  };
}

export const MANUAL_BACKUP_FILE = "manual-backup.json";
export const MANUAL_BACKUP_COMMAND = ["node", "updater/main.mjs", "manual-backup"];
export const manualBackupName = workerName => "enderchest-manual-backup-" + workerName;

export function manualBackupSpec(worker) {
  const spec = replacementSpec(worker, worker.Image);
  return {
    ...spec, Cmd: MANUAL_BACKUP_COMMAND,
    HostConfig: { ...spec.HostConfig, RestartPolicy: { Name: "no" }, AutoRemove: false },
  };
}

export const STORAGE_ID = /^[a-f0-9]{32}$/;
const absolute = path => typeof path === "string" && isAbsolute(path) && resolve(path) === path && path !== sep;
const object = value => Boolean(value && typeof value === "object" && !Array.isArray(value));
const under = (path, root) => path === root || path.startsWith(root + sep);

function validateImageStore(store) {
  const attestations = store?.backend === "classic" ? ["docker-info"]
    : store?.backend === "containerd" ? ["external-config", "embedded-config", "desktop-verified"] : [];
  if (!attestations.includes(store?.attestation) || !absolute(store.dockerRootDir)
    || !Array.isArray(store.filesystems) || store.filesystems.length < (store.backend === "classic" ? 1 : 2)
    || store.filesystems.length > 8 || !store.filesystems.some(mount => mount?.source === store.dockerRootDir)) {
    throw new Error("Docker image store must be registered from the daemon's actual storage layout");
  }
  const sources = new Set();
  const targets = new Set();
  for (const { source, target, directories } of store.filesystems) {
    if (!absolute(source) || !absolute(target) || sources.has(source) || targets.has(target)
      || !Array.isArray(directories) || directories.length < 1 || directories.length > 8
      || new Set(directories).size !== directories.length || directories.some(directory =>
        typeof directory !== "string" || directory.length > 256 || !directory.split("/").every(part =>
          /^[A-Za-z0-9._-]+$/.test(part) && part !== "." && part !== ".."))) {
      throw new Error("Invalid Docker image store filesystem registration");
    }
    sources.add(source);
    targets.add(target);
  }
}

export function assertImageStore(info, worker, store) {
  const driverType = (info.DriverStatus ?? []).find(entry => entry[0] === "driver-type")?.[1];
  const engineMode = driverType === "io.containerd.snapshotter.v1" && ["overlayfs", "overlay2"].includes(info.Driver)
    ? "containerd" : !driverType && info.Driver === "overlay2" ? "classic" : null;
  if (engineMode !== store.backend || info.DockerRootDir !== store.dockerRootDir) {
    throw new Error("Docker image store mode or daemon root changed");
  }
  for (const { source, target } of store.filesystems) {
    const mount = requireMount(worker, target, false);
    const input = worker.HostConfig.Mounts?.find(item => item.Target === target);
    if (mount.Type !== "bind" || mount.Source !== source || input?.Type !== "bind"
      || input.Source !== source || input.ReadOnly !== true || input.BindOptions?.CreateMountpoint) {
      throw new Error("Registered Docker image store filesystem is not measured by its exact read-only bind");
    }
  }
}

export function validateRegistration(engine) {
  if (!object(engine) || engine.format !== 1 || typeof engine.dockerId !== "string"
    || !/^[a-zA-Z0-9:_-]{5,128}$/.test(engine.dockerId)
    || !NAME.test(engine.project) || !NAME.test(engine.network?.name) || !CONTAINER_ID.test(engine.network?.id)
    || !object(engine.services) || Object.keys(engine.services).length !== ROLES.length
    || !IMAGE_REFERENCE.test(engine.initialImage) || !absolute(engine.backup?.root)
    || !absolute(engine.backup?.storageRoot) || !STORAGE_ID.test(engine.backup?.storageId) || !absolute(engine.gatewaySecretFile) || !absolute(engine.selectionRoot)
    || !Array.isArray(engine.backup.configuration) || engine.backup.configuration.length < 1
    || engine.backup.configuration.length > 64) throw new Error("Invalid updater engine registration");
  validateImageStore(engine.imageStore);
  const names = new Set();
  for (const role of ROLES) {
    const entry = engine.services[role];
    if (!NAME.test(entry?.name) || !HASH.test(entry?.fingerprint) || names.has(entry.name)
      || (!["app", "cleanup"].includes(role) && !IMAGE_ID.test(entry.imageId))) {
      throw new Error("Invalid updater service registration");
    }
    names.add(entry.name);
  }
  const configFiles = new Set();
  for (const entry of engine.backup.configuration) {
    if (!CONFIG_NAME.test(entry?.name) || !absolute(entry?.path) || configFiles.has(entry.name)) {
      throw new Error("Invalid updater private config registration");
    }
    configFiles.add(entry.name);
  }
  if (under(engine.backup.root, engine.backup.storageRoot) || under(engine.backup.storageRoot, engine.backup.root)
    || engine.backup.configuration.some(entry => under(entry.path, engine.backup.root)
      || under(entry.path, engine.backup.storageRoot))) throw new Error("Overlapping updater backup mounts");
  return engine;
}

export function assertRegistered(container, role, engine, installationId,
  { name = engine.services[role].name, networkIds } = {}) {
  const labels = container?.Config?.Labels;
  const expected = engine.services[role];
  const endpoint = container?.NetworkSettings?.Networks?.[engine.network.name];
  const assigned = endpoint?.NetworkID || (container?.State?.Status === "created" ? networkIds?.[engine.network.name] : undefined);
  if (!container || !CONTAINER_ID.test(container.Id) || container.Name !== "/" + name
    || labels?.[INSTALLATION_LABEL] !== installationId || labels["com.docker.compose.project"] !== engine.project
    || labels["com.docker.compose.service"] !== role
    || (!["app", "cleanup"].includes(role) && container.Image !== expected.imageId)
    || assigned !== engine.network.id
    || containerFingerprint(container, { networkIds }) !== expected.fingerprint) throw new Error("Registered updater service does not match");
  return container;
}

export function requireMount(container, target, writable) {
  const mount = container.Mounts.find(item => item.Destination === target);
  if (!mount || !["bind", "volume"].includes(mount.Type) || mount.RW !== writable || !mount.Source) {
    throw new Error("Required updater storage mount is unavailable");
  }
  return mount;
}

export function requireReadOnlyPath(container, path) {
  const mount = [...container.Mounts].filter(item => under(path, item.Destination))
    .sort((a, b) => b.Destination.length - a.Destination.length)[0];
  if (!mount || mount.RW || !["bind", "volume"].includes(mount.Type)) {
    throw new Error("Private configuration must come from a read-only mount");
  }
  return mount;
}

export function validateRoleMounts(container, rules, dockerSocketSource) {
  const host = container.HostConfig;
  if (host.Privileged || host.Binds?.length || host.VolumesFrom?.length || Object.keys(host.Tmpfs ?? {}).length) {
    throw new Error("Unsupported privileged role mount configuration");
  }
  const configured = host.Mounts ?? [];
  if (configured.length !== container.Mounts.length) throw new Error("Implicit Docker volume or mount is unsupported");
  const seen = new Set();
  for (const actual of container.Mounts) {
    const expected = rules[actual.Destination];
    const input = configured.find(mount => mount.Target === actual.Destination);
    const source = posix.normalize(actual.Source ?? "");
    const exposedSocket = ["/var/run/docker.sock", "/run/docker.sock", dockerSocketSource]
      .filter(Boolean).some(socket => under(posix.normalize(socket), source) || source === "/");
    if (exposedSocket || /(?:^|\/)[^/]*docker[^/]*\.sock(?:\/|$)/i.test(source)) {
      throw new Error("Docker socket must remain private to the updater");
    }
    if (!Object.hasOwn(rules, actual.Destination) || !input || seen.has(actual.Destination) || actual.RW !== expected.writable
      || actual.Type !== input.Type || !["bind", "volume"].includes(actual.Type)
      || (expected.source && (actual.Type !== expected.source.Type || actual.Source !== expected.source.Source
        || actual.Name !== expected.source.Name))
      || (actual.Type === "bind" && (input.BindOptions?.CreateMountpoint || !actual.Source))
      || (actual.Type === "volume" && (!actual.Name || actual.Name !== input.Source || input.VolumeOptions?.DriverConfig))) {
      throw new Error("Unsupported Docker volume or role mount");
    }
    seen.add(actual.Destination);
  }
  if (Object.keys(container.Config.Volumes ?? {}).some(path =>
    !configured.some(mount => mount.Target === path && mount.Source))) {
    throw new Error("Implicit Docker volume is unsupported");
  }
}

export function containerEnv(container) {
  const env = new Map();
  for (const entry of container.Config.Env ?? []) {
    const separator = entry.indexOf("=");
    if (separator < 1 || env.has(entry.slice(0, separator))) throw new Error("Invalid registered service environment");
    env.set(entry.slice(0, separator), entry.slice(separator + 1));
  }
  return env;
}
