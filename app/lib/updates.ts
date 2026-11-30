import "server-only";

import { createHash } from "node:crypto";
import { join } from "node:path";
import { env } from "node:process";
import { setTimeout as delay } from "node:timers/promises";
import appPackage from "@/package.json";
import { DAY_MS, RETRY_MS } from "@/updater/policy.mjs";
import { compareVersions, parseUtcTimestamp } from "@/updater/releases.mjs";
import {
  enqueueRequest, isTimeZone, isUuid, readJson, readRequest, readRequestReceipt, requestFingerprint,
  syncDirectory, UnpublishedUpdateRequest,
} from "@/updater/state.mjs";
import { readStatusSnapshot, redactJob } from "@/updater/public-status.mjs";

const UPDATE_ROOT = "/var/lib/enderchest";
const STATUS_ROOT = join(UPDATE_ROOT, "status");
const REQUESTS_ROOT = join(UPDATE_ROOT, "requests");
const HEARTBEAT_MAX_AGE = 90_000;
const MAX_CATALOG_AGE = DAY_MS + RETRY_MS;
const BOOTSTRAP_MESSAGE = "Run the matching EnderChest manual bootstrap on the host to enable dashboard updates.";
const UNAVAILABLE_MESSAGE = "The updater is unavailable. Check the updater service on the host and try again.";
const CHECK_MESSAGES = new Set([
  "The signed release catalog could not be verified.",
  "The signed release history has reached its storage limit.",
  "Automatic updates are paused until the system clock catches up.",
]);
const COMPATIBILITY_REASONS = ["updater", "platform", "upgrade-path"] as const;

type LatestRelease = {
  version: string;
  publishedAt: string;
  notes: string;
} & ({ compatibility: "compatible" | "current" } |
  { compatibility: "manual"; reason: typeof COMPATIBILITY_REASONS[number] });

export type UpdateJob = {
  id: string;
  targetVersion: string;
  trigger: "administrator" | "deadline";
  phase: "preflight" | "pull" | "warning" | "drain" | "backup" | "migrate" | "startCandidate"
    | "verify" | "commit" | "resume" | "rollback" | "completed" | "failed" | "rolled-back"
    | "recovery-required";
  createdAt: string;
  updatedAt: string;
  deadline?: string;
  warningUntil?: string;
  message?: string;
};

export type UpdatesSnapshot = {
  availability: "ready" | "bootstrap-required" | "worker-unavailable";
  catalogStatus: "checked" | "unchecked" | "failed" | "stale" | "unknown";
  message: string | null;
  currentVersion: string;
  timeZone: string;
  checkedAt: string | null;
  lastCheckError: string | null;
  latestRelease: LatestRelease | null;
  availableRelease: { version: string; notes: string; publishedAt: string; deadline: string } | null;
  automaticRelease: { version: string; deadline: string } | null;
  backupDirectory: string | null;
  activeJob: UpdateJob | null;
  history: UpdateJob[];
};

type UpdateAction =
  | { command: "check"; jobId: string }
  | { command: "install"; jobId: string; targetVersion: string }
  | { command: "watch"; jobId: string; targetJobId: string };

function validVersion(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try { return compareVersions(value, value) === 0; } catch { return false; }
}

function version(value: unknown): string {
  if (!validVersion(value)) throw new Error("Invalid published version");
  return value;
}

function timestamp(value: string): string {
  parseUtcTimestamp(value);
  return value;
}

function text(value: unknown): string {
  if (typeof value !== "string") throw new Error("Invalid published text");
  return value.replace(/[<>]/g, "").slice(0, 256);
}

async function workerReady(installationId: string): Promise<boolean> {
  try {
    const heartbeat = await readJson(join(STATUS_ROOT, "worker-health.json"), 1024);
    const age = Date.now() - parseUtcTimestamp(heartbeat?.seenAt);
    return heartbeat.installationId === installationId && Object.keys(heartbeat).length === 2
      && age >= 0 && age <= HEARTBEAT_MAX_AGE;
  } catch {
    return false;
  }
}

export async function readUpdates(): Promise<UpdatesSnapshot> {
  const installationId = env.ENDER_UPDATE_INSTALLATION_ID;
  const unavailable: UpdatesSnapshot = {
    availability: installationId ? "worker-unavailable" : "bootstrap-required",
    catalogStatus: "unchecked",
    message: installationId ? UNAVAILABLE_MESSAGE : BOOTSTRAP_MESSAGE,
    currentVersion: appPackage.version,
    timeZone: "UTC",
    checkedAt: null, lastCheckError: null, latestRelease: null, availableRelease: null,
    automaticRelease: null, backupDirectory: null, activeJob: null, history: [],
  };
  if (!installationId || !isUuid(installationId)) return unavailable;

  try {
    const [snapshot, healthy] = await Promise.all([
      readStatusSnapshot(STATUS_ROOT, installationId),
      workerReady(installationId),
    ]);
    if (snapshot.currentVersion !== appPackage.version) return unavailable;
    const timeZone = snapshot.timeZone === undefined ? "UTC" : snapshot.timeZone;
    if (!isTimeZone(timeZone)) return unavailable;

    const now = Date.now();
    const checkedAt = snapshot.checkedAt === null ? null : timestamp(snapshot.checkedAt);
    const checkAge = checkedAt === null ? null : now - Date.parse(checkedAt);
    const lastCheckError = snapshot.lastCheckError === null ? null
      : CHECK_MESSAGES.has(snapshot.lastCheckError) ? snapshot.lastCheckError : "The update check failed.";
    const catalogStatus = lastCheckError ? "failed" : checkAge === null ? "unchecked"
      : checkAge < 0 || checkAge > MAX_CATALOG_AGE ? "stale" : "checked";

    const latest = snapshot.latestRelease;
    let latestRelease: LatestRelease | null = null;
    if (latest != null) {
      const fields = { version: version(latest.version), notes: text(latest.notes), publishedAt: timestamp(latest.publishedAt) };
      if (latest.compatibility === "manual" && COMPATIBILITY_REASONS.includes(latest.reason)) {
        latestRelease = { ...fields, compatibility: "manual", reason: latest.reason };
      } else if (latest.compatibility === "current" || latest.compatibility === "compatible") {
        latestRelease = { ...fields, compatibility: latest.compatibility };
      } else {
        throw new Error("Invalid published compatibility");
      }
    }
    const available = snapshot.availableRelease;
    const automatic = snapshot.automaticRelease;
    return {
      ...unavailable,
      ...(healthy && { availability: "ready", message: null }),
      catalogStatus: snapshot.latestRelease === undefined && catalogStatus === "checked" ? "unknown" : catalogStatus,
      checkedAt, lastCheckError, latestRelease, timeZone,
      availableRelease: available && { version: version(available.version), notes: text(available.notes),
        publishedAt: timestamp(available.publishedAt), deadline: timestamp(available.deadline) },
      automaticRelease: automatic && { version: version(automatic.version), deadline: timestamp(automatic.deadline) },
      backupDirectory: text(snapshot.backupDirectory),
      activeJob: snapshot.activeJob && redactJob(snapshot.activeJob),
      history: snapshot.history.map(redactJob),
    };
  } catch {
    return unavailable;
  }
}

function parseAction(value: unknown): UpdateAction | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const body = value as Record<string, unknown>;
  const { command, jobId, targetVersion, targetJobId } = body;
  if (typeof jobId !== "string" || !isUuid(jobId)) return null;
  const fields = Object.keys(body).length;
  if (command === "check" && fields === 2) return { command, jobId };
  if (fields !== 3) return null;
  if (command === "install" && validVersion(targetVersion)) return { command, jobId, targetVersion };
  if (command === "watch" && typeof targetJobId === "string" && isUuid(targetJobId) && targetJobId !== jobId) {
    return { command, jobId, targetJobId };
  }
  return null;
}

function capabilityHash(authorization: string | null): string | null {
  const token = authorization && /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(authorization)?.[1];
  if (!token || Buffer.from(token, "base64url").toString("base64url") !== token) return null;
  return createHash("sha256").update(token).digest("hex");
}

type QueueOutcome = "request-rejected" | "request-identity-conflict" | "request-processed" | "request-status-unknown";
type QueueResponse = { status: 202; jobId: string } | { status: 400 | 409 | 503; error: string; code?: QueueOutcome };

function conflict(error: string, code: QueueOutcome = "request-rejected"): QueueResponse {
  return { status: 409, error, code };
}

function uncertainRequest(): QueueResponse {
  return conflict("Could not confirm the existing update request.", "request-status-unknown");
}

function identityConflict(): QueueResponse {
  return conflict("This update request ID is already in use.", "request-identity-conflict");
}

function unavailableRequest(message: string): QueueResponse {
  return { status: 503, error: message, code: "request-rejected" };
}

async function receiptEvidence(installationId: string, jobId: string, fingerprint: string): Promise<QueueResponse | null> {
  try {
    const recorded = await readRequestReceipt(STATUS_ROOT, installationId, jobId);
    if (recorded === fingerprint) return conflict("This update request ID has already been processed.", "request-processed");
    return recorded === null ? null : identityConflict();
  } catch {
    return uncertainRequest();
  }
}

async function requestEvidence(installationId: string, jobId: string, fingerprint: string): Promise<QueueResponse | null> {
  const recorded = () => receiptEvidence(installationId, jobId, fingerprint);
  const initialReceipt = await recorded();
  if (initialReceipt) return initialReceipt;

  let unreadable = false;
  let queued: QueueResponse | null = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const existing = await readRequest(REQUESTS_ROOT, jobId + ".json");
      if (requestFingerprint(existing) === fingerprint) {
        // Another submitter may have linked the record but not yet synced it.
        await syncDirectory(REQUESTS_ROOT);
        queued = { status: 202, jobId };
      } else {
        queued = conflict("This update request ID is already in use.");
      }
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") break;
      unreadable = true;
      // A publisher briefly holds two links before the queue record can be read.
      await delay(10);
    }
  }
  // The worker may have consumed and unlinked the earlier identity while
  // the app was looking up its queue record. The durable receipt wins.
  return await recorded() ?? queued ?? (unreadable ? uncertainRequest() : null);
}

export async function requestUpdate(body: unknown, authorization: string | null, actorUserId: string): Promise<QueueResponse> {
  const action = parseAction(body);
  if (!action) return { status: 400, error: "Invalid update request." };
  const statusTokenHash = action.command === "check" ? null : capabilityHash(authorization);
  if (action.command !== "check" && !statusTokenHash) return { status: 400, error: "Invalid status capability." };

  const request = { ...action, actorUserId, requestedAt: new Date().toISOString(),
    ...(statusTokenHash && { statusTokenHash }) };
  const fingerprint = requestFingerprint(request);
  const installationId = env.ENDER_UPDATE_INSTALLATION_ID;
  if (!installationId || !isUuid(installationId)) {
    return unavailableRequest(installationId ? UNAVAILABLE_MESSAGE : BOOTSTRAP_MESSAGE);
  }
  const evidence = () => requestEvidence(installationId, action.jobId, fingerprint);
  const existing = await evidence();
  if (existing) return existing;

  const snapshot = await readUpdates();
  const { activeJob, history } = snapshot;
  const processed = activeJob?.id === action.jobId ? activeJob : history.find(job => job.id === action.jobId);
  if (processed) {
    return await evidence() ?? (action.command === "install" && processed.trigger === "administrator"
      && processed.targetVersion === action.targetVersion ? uncertainRequest() : conflict("This update request ID is already in use."));
  }
  if (snapshot.availability !== "ready") {
    return await evidence() ?? unavailableRequest(snapshot.message ?? UNAVAILABLE_MESSAGE);
  }
  if (action.command === "install") {
    if (activeJob) return await evidence() ?? conflict("An update is already in progress.");
    if (snapshot.catalogStatus !== "checked" || snapshot.availableRelease?.version !== action.targetVersion) {
      return await evidence() ?? conflict("Check for updates and confirm the currently available version.");
    }
  }
  if (action.command === "watch" && activeJob?.id !== action.targetJobId && !history.some(job => job.id === action.targetJobId)) {
    return await evidence() ?? conflict("That update job is no longer available.");
  }

  const beforePublish = await evidence();
  if (beforePublish) return beforePublish;
  try {
    await enqueueRequest(REQUESTS_ROOT, request);
  } catch (cause) {
    const reconciled = await evidence();
    if (reconciled) return reconciled;
    if ((cause as NodeJS.ErrnoException).code === "EEXIST") return uncertainRequest();
    return { status: 503, error: UNAVAILABLE_MESSAGE,
      ...(cause instanceof UnpublishedUpdateRequest && { code: "request-rejected" as const }) };
  }
  return await receiptEvidence(installationId, action.jobId, fingerprint) ?? { status: 202, jobId: action.jobId };
}
