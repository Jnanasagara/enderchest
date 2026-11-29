import { constants } from "node:fs";
import { link, open, rename, unlink } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { compareVersions, parseReleasePublicKey, parseUtcTimestamp } from "./releases.mjs";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const isUuid = value => typeof value === "string" && UUID.test(value);
export const REQUEST_RECEIPT_FILE = "request-receipts.json";
export const MAX_REQUEST_RECEIPTS = 256;
const record = value => value !== null && typeof value === "object" && !Array.isArray(value);
const fields = (value, names) => record(value) && Object.keys(value).length === names.length
  && names.every(name => Object.hasOwn(value, name));

export function isTimeZone(value) {
  // Intl also accepts offset identifiers, which do not encode host DST rules.
  if (typeof value !== "string" || !/^[A-Za-z][A-Za-z0-9._+/-]{0,99}$/.test(value)) return false;
  try {
    new Intl.DateTimeFormat("en", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

export function validateConfig(config) {
  if (!record(config) || config.format !== 1 || !isUuid(config.installationId)
      || config.updaterVersion !== "1.0.0" || typeof config.platform !== "string"
      || !/^linux\/[a-z0-9]+(?:\/[a-z0-9]+)?$/.test(config.platform)
      || !record(config.trustedKeys) || !Object.keys(config.trustedKeys).length
      || !fields(config.paths, ["requests", "journal", "status"])
      || !fields(config.source, ["catalogUrl", "signatureUrl"])
      || (config.timeZone !== undefined && !isTimeZone(config.timeZone))
      || typeof config.backupDirectory !== "string" || !config.backupDirectory.length) {
    throw new Error("Invalid controller configuration");
  }
  compareVersions(config.currentVersion, config.currentVersion);
  for (const [id, pem] of Object.entries(config.trustedKeys)) {
    if (!id) throw new Error("Invalid release key ID");
    parseReleasePublicKey(pem);
  }
  const roots = Object.values(config.paths);
  for (const path of roots) {
    if (!isAbsolute(path) || path !== resolve(path) || path === sep
        || roots.filter(other => other === path || other.startsWith(path + sep)).length !== 1) {
      throw new Error("Updater mounts must have distinct absolute paths");
    }
  }
  for (const address of Object.values(config.source)) {
    if (typeof address !== "string") throw new Error("Invalid catalog source");
    const url = new URL(address);
    if (url.protocol !== "https:" || url.username || url.password) throw new Error("Invalid catalog source");
  }
  return config;
}

export async function loadConfig(path) {
  return validateConfig(await readJson(path, 256 * 1024));
}

export async function syncDirectory(path) {
  const dir = await open(path, constants.O_RDONLY | constants.O_DIRECTORY);
  try { await dir.sync(); } finally { await dir.close(); }
}

// NOFOLLOW and NONBLOCK also keep linked files, devices and named pipes out of the queue.
// Bound the actual read: a writer can grow a file after fstat returns.
export async function readJson(path, limit) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit) throw new Error("Invalid updater file");
    const bytes = Buffer.alloc(stat.size + 1);
    let used = 0;
    while (used < bytes.length) {
      const { bytesRead } = await handle.read(bytes, used, bytes.length - used);
      if (!bytesRead) break;
      used += bytesRead;
    }
    if (used !== stat.size) throw new Error("Updater file changed during read");
    return JSON.parse(new TextDecoder("utf-8", {fatal:true}).decode(bytes.subarray(0, used)));
  } finally {
    await handle.close();
  }
}

export class UnpublishedUpdateRequest extends Error {
  constructor(cause) {
    super("Update request was not published", { cause });
    this.code = cause?.code;
  }
}

async function writeJson(path, value, mode, exclusive) {
  const directory = dirname(path);
  const temporary = join(directory, "." + randomUUID() + ".tmp");
  let linked = false;
  try {
    const handle = await open(temporary, "wx", 0o600);
    try {
      try {
        await handle.writeFile(JSON.stringify(value) + "\n");
        await handle.chmod(mode);
        await handle.sync();
      } finally {
        await handle.close();
      }
      if (exclusive) {
        await link(temporary, path);
        linked = true;
      } else await rename(temporary, path);
    } finally {
      await unlink(temporary).catch(error => { if (error.code !== "ENOENT") throw error; });
    }
    await syncDirectory(directory);
  } catch (error) {
    if (exclusive && !linked) throw new UnpublishedUpdateRequest(error);
    throw error;
  }
}

export async function atomicWriteJson(path, value, mode = 0o600) {
  await writeJson(path, value, mode, false);
}

export function validateRequest(request) {
  const names = ["command", "jobId", "actorUserId", "requestedAt"];
  if (request?.command === "install") {
    names.push("targetVersion", "statusTokenHash");
    compareVersions(request.targetVersion, request.targetVersion);
  } else if (request?.command === "watch") {
    names.push("targetJobId", "statusTokenHash");
    if (!isUuid(request.targetJobId)) throw new Error("Invalid watched job");
  } else if (request?.command !== "check") {
    throw new Error("Invalid updater command");
  }
  if (!fields(request, names) || !isUuid(request.jobId) || !isUuid(request.actorUserId)
      || (request.command !== "check" && (typeof request.statusTokenHash !== "string"
        || !/^[0-9a-f]{64}$/.test(request.statusTokenHash)))) {
    throw new Error("Invalid updater request");
  }
  parseUtcTimestamp(request.requestedAt);
  return request;
}

export async function enqueueRequest(directory, request) {
  const value = validateRequest(structuredClone(request));
  if (Buffer.byteLength(JSON.stringify(value)) >= 4096) throw new Error("Updater request too large");
  await writeJson(join(directory, value.jobId + ".json"), value, 0o644, true);
}

export async function readRequest(directory, name) {
  const id = name.slice(0, -5);
  if (!isUuid(id) || name !== id + ".json") throw new Error("Invalid request filename");
  const request = validateRequest(await readJson(join(directory, name), 4096));
  if (id !== request.jobId) throw new Error("Request ID mismatch");
  return request;
}

export function requestFingerprint(value) {
  const { command, jobId, actorUserId, targetVersion, targetJobId, statusTokenHash } = validateRequest(value);
  // Server-assigned requestedAt can change across retries without changing the approval.
  return createHash("sha256").update(JSON.stringify([
    command, jobId, actorUserId, targetVersion ?? targetJobId ?? null, statusTokenHash ?? null,
  ])).digest("hex");
}

export function validRequestReceipts(value) {
  return record(value) && Object.keys(value).length <= MAX_REQUEST_RECEIPTS
    && Object.entries(value).every(([id, digest]) => isUuid(id)
      && typeof digest === "string" && /^[0-9a-f]{64}$/.test(digest));
}

export async function readRequestReceipt(directory, installationId, jobId) {
  let state;
  try {
    state = await readJson(join(directory, REQUEST_RECEIPT_FILE), 64 * 1024);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  if (!fields(state, ["installationId", "receipts"]) || state.installationId !== installationId
    || !validRequestReceipts(state.receipts)) throw new Error("Invalid request receipts");
  return Object.hasOwn(state.receipts, jobId) ? state.receipts[jobId] : null;
}
