import { createHash, timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import { CAPABILITY_CLOCK_FILE } from "./gateway-state.mjs";
import { clockMilliseconds, compareVersions, parseUtcTimestamp } from "./releases.mjs";
import { atomicWriteJson, isUuid, readJson } from "./state.mjs";

const BEFORE_MAINTENANCE = new Set(["preflight", "pull", "warning"]);
const MAINTENANCE = new Set([
  "drain", "backup", "migrate", "startCandidate", "verify", "commit", "resume", "rollback", "recovery-required",
]);
const TERMINAL = new Set(["completed", "failed", "rolled-back"]);
const PUBLIC_MESSAGES = new Set([
  "Update prerequisites could not be verified.",
  "Update recovery requires local attention.",
  "Automatic updates are paused until the system clock catches up.",
  "Another update is already in progress.",
  "The previous version was restored.",
]);
const HEX_HASH = /^[0-9a-f]{64}$/;

export function snapshotNeedsMaintenance(snapshot) {
  return snapshot.activeJob !== null && MAINTENANCE.has(snapshot.activeJob.phase);
}

export async function readStatusSnapshot(statusRoot, installationId) {
  const snapshot = await readJson(join(statusRoot, "snapshot.json"), 64 * 1024);
  const active = snapshot?.activeJob;
  if (snapshot?.configured !== true || snapshot.installationId !== installationId
      || !Array.isArray(snapshot.history) || snapshot.history.length > 50
      || (active !== null && (!isUuid(active?.id)
        || !(BEFORE_MAINTENANCE.has(active.phase) || MAINTENANCE.has(active.phase))))) {
    throw new Error("Invalid managed status");
  }
  return snapshot;
}

function redactJob(job) {
  const { id, targetVersion, trigger, phase, createdAt, updatedAt, warningUntil, message } = job;
  if (!isUuid(id) || !["administrator", "deadline"].includes(trigger)
      || !(BEFORE_MAINTENANCE.has(phase) || MAINTENANCE.has(phase) || TERMINAL.has(phase))) {
    throw new Error("Invalid published job status");
  }
  compareVersions(targetVersion, targetVersion);
  parseUtcTimestamp(createdAt);
  parseUtcTimestamp(updatedAt);
  if (warningUntil !== undefined) parseUtcTimestamp(warningUntil);
  return {
    id, targetVersion, trigger, phase, createdAt, updatedAt,
    ...(warningUntil !== undefined && { warningUntil }),
    ...(PUBLIC_MESSAGES.has(message) && { message }),
  };
}

async function readClock(path) {
  const state = await readJson(path, 1024);
  if (!Number.isSafeInteger(state?.highWater) || Object.keys(state).length !== 1) {
    throw new Error("Invalid capability clock");
  }
  return clockMilliseconds(state.highWater);
}

async function createExpiryClock(stateRoot, clock, initialize) {
  const path = join(stateRoot, CAPABILITY_CLOCK_FILE);
  let highWater;
  let failed = false;
  let updates = Promise.resolve();
  try {
    try { highWater = await readClock(path); } catch (error) {
      if (error.code !== "ENOENT" || !initialize) throw error;
      highWater = clockMilliseconds(clock());
      await atomicWriteJson(path, { highWater });
    }
  } catch { failed = true; }

  return () => {
    const update = updates.then(async () => {
      if (failed) throw new Error("Capability clock unavailable");
      try {
        const stored = await readClock(path);
        highWater = Math.max(highWater, stored, clockMilliseconds(clock()));
        if (highWater !== stored) await atomicWriteJson(path, { highWater });
        return highWater;
      } catch (error) {
        failed = true;
        throw error;
      }
    });
    updates = update.catch(() => {});
    return update;
  };
}

async function matchingExpiry(statusRoot, jobId, candidate) {
  const grants = await readJson(join(statusRoot, "status-auth.json"), 64 * 1024);
  if (grants === null || typeof grants !== "object" || Array.isArray(grants)) {
    throw new Error("Invalid capability grants");
  }
  if (!Object.hasOwn(grants, jobId)) return null;
  if (!Array.isArray(grants[jobId]) || grants[jobId].length > 8) {
    throw new Error("Invalid capability grants");
  }
  let expiresAt = null;
  for (const grant of grants[jobId]) {
    if (typeof grant?.hash !== "string" || !HEX_HASH.test(grant.hash)) {
      throw new Error("Invalid capability grant");
    }
    const expiry = parseUtcTimestamp(grant.expiresAt);
    if (timingSafeEqual(candidate, Buffer.from(grant.hash, "hex"))) expiresAt = expiry;
  }
  return expiresAt;
}

export async function createStatusReader({ statusRoot, stateRoot, installationId, clock, initialize }) {
  const observeExpiryTime = await createExpiryClock(stateRoot, clock, initialize);
  return async (jobId, authorization) => {
    const match = typeof authorization === "string" && /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(authorization);
    if (!isUuid(jobId) || !match) return { status: 401 };

    const candidate = createHash("sha256").update(match[1]).digest();
    const expiry = await matchingExpiry(statusRoot, jobId, candidate);
    if (expiry === null) return { status: 401 };
    const now = await observeExpiryTime();
    if (expiry <= now) return { status: 401 };

    const snapshot = await readStatusSnapshot(statusRoot, installationId);
    const job = snapshot.activeJob?.id === jobId ? snapshot.activeJob
      : snapshot.history.find(entry => entry?.id === jobId);
    // Revocations published during the clock write or snapshot read take effect here.
    const currentExpiry = await matchingExpiry(statusRoot, jobId, candidate);
    if (currentExpiry === null || currentExpiry <= now) return { status: 401 };
    return job ? { status: 200, job: redactJob(job) } : { status: 404 };
  };
}
