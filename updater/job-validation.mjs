import { WARNING_MS, selectUpdate } from "./policy.mjs";
import { compareVersions, parseUtcTimestamp } from "./releases.mjs";
import { isUuid } from "./state.mjs";

export const STEPS = Object.freeze({
  preflight: "pull", pull: "drain", drain: "backup", backup: "migrate",
  migrate: "startCandidate", startCandidate: "verify", verify: "commit",
  commit: "resume", rollback: "resume", resume: "completed",
});

const BEFORE_MAINTENANCE = new Set(["preflight", "pull", "warning"]);
const BEFORE_VERIFIED_BACKUP = new Set([...BEFORE_MAINTENANCE, "drain", "backup"]);
const AFTER_MIGRATION = new Set(["startCandidate", "verify", "commit"]);
const NON_ENGINE_PHASES = new Set(["warning", "recovery-required"]);
const HISTORY_PHASES = new Set(["completed", "failed", "rolled-back"]);

export function isVerifiedBackup(backup) {
  return backup !== null && typeof backup === "object" && !Array.isArray(backup) && backup.verified === true;
}

export function hasSignedMigrations(names, release) {
  if (!Array.isArray(names) || new Set(names).size !== names.length) return false;
  const signed = new Set(release.migrations.map(migration => migration.name));
  return names.every(name => signed.has(name));
}

function isTimestamp(value) {
  try {
    parseUtcTimestamp(value);
    return true;
  } catch {
    return false;
  }
}

function isGrant(grant) {
  return grant && typeof grant.hash === "string" && /^[0-9a-f]{64}$/.test(grant.hash)
    && isTimestamp(grant.expiresAt);
}

function validJobRecord(job) {
  return isUuid(job?.id) && (job.trigger === "administrator" || job.trigger === "deadline")
    && (job.trigger === "administrator" ? isUuid(job.actorUserId) : job.actorUserId === undefined)
    && isTimestamp(job.createdAt) && isTimestamp(job.updatedAt)
    && (job.warningUntil === null || (job.trigger === "deadline" && isTimestamp(job.warningUntil)))
    && (job.message === null || (typeof job.message === "string" && job.message.length <= 256))
    && (job.approvalGrant === null || (job.trigger === "administrator" && isGrant(job.approvalGrant)))
    && Array.isArray(job.watchGrants) && job.watchGrants.length <= (job.trigger === "administrator" ? 7 : 8)
    && job.watchGrants.every(isGrant);
}

export function validHistoryJob(job) {
  if (!validJobRecord(job) || !HISTORY_PHASES.has(job.phase)) return false;
  try {
    compareVersions(job.targetVersion, job.targetVersion);
    return true;
  } catch {
    return false;
  }
}

export function validActiveJob(job, { observedReleases, currentVersion, maxClock }, config) {
  if (!validJobRecord(job) || !Object.hasOwn(observedReleases, job.targetVersion)) return false;
  const { phase, inFlight, backup, appliedMigrations, warningUntil, rolledBack, rollbackWasMutating } = job;
  const hold = phase === "recovery-required";
  if ((!Object.hasOwn(STEPS, phase) && !NON_ENGINE_PHASES.has(phase))
    || (inFlight !== null && (!Object.hasOwn(STEPS, inFlight) || (!hold && inFlight !== phase)))
    || typeof job.reconciling !== "boolean" || typeof rolledBack !== "boolean"
    || typeof rollbackWasMutating !== "boolean" || job.maintenance !== !BEFORE_MAINTENANCE.has(phase)
    || (hold && job.reconciling)) return false;

  const release = observedReleases[job.targetVersion];
  try {
    if (!selectUpdate([release], { currentVersion: job.previousVersion, updaterVersion: config.updaterVersion,
      platform: config.platform, now: job.createdAt, automatic: job.trigger === "deadline" })) return false;
  } catch {
    return false;
  }
  const committed = phase === "resume" && !rolledBack;
  const rollback = phase === "rollback" || (phase === "resume" && rolledBack);
  if (!hold && ((rolledBack && phase !== "resume") || (rollbackWasMutating && !rollback))) return false;
  if (currentVersion !== (committed ? job.targetVersion : job.previousVersion)
    && !(hold && !rolledBack && currentVersion === job.targetVersion
      && (inFlight === null || inFlight === "resume") && isVerifiedBackup(backup))) return false;

  const needsBackup = (!hold && !rollback && !BEFORE_VERIFIED_BACKUP.has(phase)) || rollbackWasMutating;
  if ((backup !== null && !isVerifiedBackup(backup)) || (needsBackup && backup === null)
    || (BEFORE_VERIFIED_BACKUP.has(phase) && backup !== null) || !hasSignedMigrations(appliedMigrations, release)
    || (appliedMigrations.length > 0 && (rolledBack || (!hold && !committed && !AFTER_MIGRATION.has(phase))))) {
    return false;
  }

  if (job.trigger === "administrator") return phase !== "warning";
  if (phase === "preflight" || phase === "pull") return warningUntil === null;
  if (warningUntil === null) return hold || rollback;
  const warningEnd = parseUtcTimestamp(warningUntil);
  return warningEnd >= parseUtcTimestamp(job.createdAt) + WARNING_MS
    && (phase === "warning" || hold || rollback || maxClock >= warningEnd);
}
