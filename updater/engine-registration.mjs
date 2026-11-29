import { createHash } from "node:crypto";
import { isAbsolute, resolve, sep } from "node:path";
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

const absolute = path => typeof path === "string" && isAbsolute(path) && resolve(path) === path && path !== sep;
const object = value => Boolean(value && typeof value === "object" && !Array.isArray(value));
const under = (path, root) => path === root || path.startsWith(root + sep);

export function validateRegistration(engine) {
  if (!object(engine) || engine.format !== 1 || typeof engine.dockerId !== "string"
    || !/^[a-zA-Z0-9:_-]{5,128}$/.test(engine.dockerId)
    || !NAME.test(engine.project) || !NAME.test(engine.network?.name) || !CONTAINER_ID.test(engine.network?.id)
    || !object(engine.services) || Object.keys(engine.services).length !== ROLES.length
    || !IMAGE_REFERENCE.test(engine.initialImage) || !absolute(engine.backup?.root)
    || !absolute(engine.backup?.storageRoot) || !absolute(engine.gatewaySecretFile) || !absolute(engine.selectionRoot)
    || !Array.isArray(engine.backup.configuration) || engine.backup.configuration.length < 1
    || engine.backup.configuration.length > 64) throw new Error("Invalid updater engine registration");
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

export function containerEnv(container) {
  const env = new Map();
  for (const entry of container.Config.Env ?? []) {
    const separator = entry.indexOf("=");
    if (separator < 1 || env.has(entry.slice(0, separator))) throw new Error("Invalid registered service environment");
    env.set(entry.slice(0, separator), entry.slice(separator + 1));
  }
  return env;
}
