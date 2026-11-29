import { createHash, timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import { CAPABILITY_CLOCK_FILE } from "./gateway-state.mjs";
import { readStatusSnapshot, redactJob } from "./public-status.mjs";
import { clockMilliseconds, parseUtcTimestamp } from "./releases.mjs";
import { atomicWriteJson, isUuid, readJson } from "./state.mjs";

const HEX_HASH = /^[0-9a-f]{64}$/;

async function readClock(path) {
  const state = await readJson(path, 1024);
  if (!Number.isSafeInteger(state?.highWater) || Object.keys(state).length !== 1) {
    throw new Error("Invalid capability clock");
  }
  return clockMilliseconds(state.highWater);
}

async function createExpiryClock(stateRoot, clock) {
  const path = join(stateRoot, CAPABILITY_CLOCK_FILE);
  let highWater;
  let failed = false;
  let updates = Promise.resolve();
  try { highWater = await readClock(path); } catch { failed = true; }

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

export async function createStatusReader({ statusRoot, stateRoot, installationId, clock }) {
  const observeExpiryTime = await createExpiryClock(stateRoot, clock);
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
