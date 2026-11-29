import { join } from "node:path";
import { compareVersions, parseUtcTimestamp } from "./releases.mjs";
import { isUuid, readJson } from "./state.mjs";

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

export function redactJob(job) {
  const { id, targetVersion, trigger, phase, createdAt, updatedAt, deadline, warningUntil, message } = job;
  if (!isUuid(id) || !["administrator", "deadline"].includes(trigger)
      || !(BEFORE_MAINTENANCE.has(phase) || MAINTENANCE.has(phase) || TERMINAL.has(phase))) {
    throw new Error("Invalid published job status");
  }
  compareVersions(targetVersion, targetVersion);
  parseUtcTimestamp(createdAt);
  parseUtcTimestamp(updatedAt);
  if (deadline !== undefined) parseUtcTimestamp(deadline);
  if (warningUntil !== undefined) parseUtcTimestamp(warningUntil);
  return {
    id, targetVersion, trigger, phase, createdAt, updatedAt,
    ...(deadline !== undefined && { deadline }),
    ...(warningUntil !== undefined && { warningUntil }),
    ...(PUBLIC_MESSAGES.has(message) && { message }),
  };
}
