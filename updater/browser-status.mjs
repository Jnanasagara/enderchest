const STORAGE_KEY = "enderchest.update-progress.v1";
const SUBMISSION_KEY = "enderchest.update-submission.v1";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const CAPABILITY = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
const VERSION = /^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/;
const SLOW_PENDING_AFTER = 30_000;

export const phaseLabels = {
  preflight: "Checking update prerequisites",
  pull: "Downloading verified release",
  warning: "Maintenance warning",
  drain: "Waiting for active operations",
  backup: "Creating and verifying backup",
  migrate: "Applying database migrations",
  startCandidate: "Starting the new version",
  verify: "Verifying the new version",
  commit: "Recording the installed version",
  resume: "Restoring access",
  rollback: "Restoring the previous version",
  completed: "Completed",
  failed: "Failed",
  "rolled-back": "Previous version restored",
  "recovery-required": "Local recovery required",
};
const END_STATES = new Set(["completed", "failed", "rolled-back"]);
const MESSAGES = new Set([
  "Update prerequisites could not be verified.",
  "Update recovery requires local attention.",
  "Automatic updates are paused until the system clock catches up.",
  "Another update is already in progress.",
  "The previous version was restored.",
]);

/** @typedef {{jobId: string, token: string, requestedAt: number, observed: boolean, command?: "install" | "watch"}} StatusCapability */
/** @typedef {{command:"install", jobId:string, targetVersion:string} | {command:"watch", jobId:string, targetJobId:string}} TrackedRequest */
/** @typedef {{request: TrackedRequest, capability: StatusCapability, delivery?: "queued" | "processed"}} UpdateSubmission */
/** @typedef {import("../app/lib/updates").UpdateJob} UpdateJob */
/** @typedef {{state: "waiting" | "denied" | "unavailable"} | {state: "job", job: UpdateJob}} Progress */

export const progressMessages = {
  unconfirmed: "The update request result is unknown.",
  queued: "Request queued. Waiting for the updater to publish progress.",
  processed: "Request processed. Waiting for the updater to publish progress.",
  waiting: "Waiting for the updater to publish progress.",
  denied: "Progress access expired or was revoked.",
  unavailable: "Progress is temporarily unavailable. Trying again.",
};

export function newUpdateId() {
  // getRandomValues also works for legacy local HTTP deployments.
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}

/** @param {string} jobId @param {"install" | "watch"} command @returns {StatusCapability} */
export function newStatusCapability(jobId, command) {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const token = btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return { jobId, token, requestedAt: Date.now(), observed: false, command };
}

/** @returns {StatusCapability | null} */
function statusCapability(record) {
  if (record && typeof record.jobId === "string" && UUID.test(record.jobId)
      && typeof record.token === "string" && CAPABILITY.test(record.token)
      && Number.isSafeInteger(record.requestedAt) && typeof record.observed === "boolean") {
    const { jobId, token, requestedAt, observed, command } = record;
    return { jobId, token, requestedAt, observed, ...((command === "install" || command === "watch") && { command }) };
  }
  return null;
}

/** @returns {StatusCapability | null} */
export function restoreStatusCapability() {
  try {
    return statusCapability(JSON.parse(sessionStorage.getItem(STORAGE_KEY) ?? "null"));
  } catch { /* Storage can be disabled in the browser. */ }
  return null;
}

/** @param {StatusCapability | null} capability */
export function storeStatusCapability(capability) {
  if (capability) sessionStorage.setItem(STORAGE_KEY, JSON.stringify(capability));
  else sessionStorage.removeItem(STORAGE_KEY);
}

/** @returns {UpdateSubmission | null} */
export function restoreUpdateSubmission() {
  try {
    const value = JSON.parse(sessionStorage.getItem(SUBMISSION_KEY) ?? "null");
    const capability = statusCapability(value?.capability);
    if (!capability || typeof value.request?.jobId !== "string" || !UUID.test(value.request.jobId)) return null;
    const { jobId, command, targetVersion, targetJobId } = value.request;
    const delivery = value.delivery === "queued" || value.delivery === "processed" ? value.delivery : undefined;
    if (command === "install" && command === capability.command && jobId === capability.jobId
        && typeof targetVersion === "string" && VERSION.test(targetVersion)) {
      return { request: { jobId, command, targetVersion }, capability, delivery };
    }
    if (command === "watch" && command === capability.command && jobId !== capability.jobId && targetJobId === capability.jobId) {
      return { request: { jobId, command, targetJobId }, capability, delivery };
    }
  } catch { /* Storage can be disabled in the browser. */ }
  return null;
}

/** @param {UpdateSubmission} submission */
export function storeUpdateSubmission(submission) {
  sessionStorage.setItem(SUBMISSION_KEY, JSON.stringify(submission));
}

/** @param {UpdateSubmission} submission */
export function discardUpdateSubmission(submission) {
  if (restoreUpdateSubmission()?.capability.token !== submission.capability.token) return false;
  sessionStorage.removeItem(SUBMISSION_KEY);
  return true;
}

/** @param {UpdateSubmission} submission */
export function promoteStatusCapability(submission) {
  if (restoreUpdateSubmission()?.capability.token !== submission.capability.token) return null;
  const capability = { ...submission.capability, observed: true };
  storeStatusCapability(capability);
  sessionStorage.removeItem(SUBMISSION_KEY);
  return capability;
}

/** @param {string} jobId @returns {UpdateJob} */
function publicJob(value, jobId) {
  const { id, targetVersion, trigger, phase, createdAt, updatedAt, deadline, warningUntil, message } = value;
  if (id !== jobId || typeof targetVersion !== "string" || !VERSION.test(targetVersion)
      || !["administrator", "deadline"].includes(trigger) || !Object.hasOwn(phaseLabels, phase)
      || ![createdAt, updatedAt].every(value => typeof value === "string" && Number.isFinite(Date.parse(value)))) {
    throw new Error("Invalid update progress");
  }
  return { id, targetVersion, trigger, phase, createdAt, updatedAt,
    ...(typeof deadline === "string" && Number.isFinite(Date.parse(deadline)) && { deadline }),
    ...(typeof warningUntil === "string" && Number.isFinite(Date.parse(warningUntil)) && { warningUntil }),
    ...(MESSAGES.has(message) && { message }) };
}

/** @param {StatusCapability} capability @param {(progress: Progress) => void} onProgress */
export function trackUpdateProgress(capability, onProgress) {
  const controller = new AbortController();
  let observed = capability.observed;
  let timer;

  async function poll() {
    let interval = 2500;
    try {
      const response = await fetch("/__enderchest/update-status/" + capability.jobId, {
        headers: { authorization: "Bearer " + capability.token },
        credentials: "omit", cache: "no-store", redirect: "error",
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]),
      });
      if (controller.signal.aborted) return;
      if (response.status === 401 || response.status === 404) {
        if (observed) {
          onProgress({ state: "denied" });
          return;
        }
        onProgress({ state: "waiting" });
        // A long worker step can delay the initial grant publication. The
        // grant lifetime begins at publication, so these reads prove no expiry.
        if (Date.now() - capability.requestedAt >= SLOW_PENDING_AFTER) interval = 10_000;
      } else {
        if (!response.ok) throw new Error("Unavailable update progress");
        const job = publicJob(await response.json(), capability.jobId);
        if (controller.signal.aborted) return;
        if (!observed) {
          observed = true;
          if (restoreStatusCapability()?.token === capability.token) {
            try { storeStatusCapability({ ...capability, observed }); } catch { /* Still usable in this tab. */ }
          }
        }
        onProgress({ state: "job", job });
        if (END_STATES.has(job.phase)) return;
      }
    } catch {
      if (controller.signal.aborted) return;
      onProgress({ state: "unavailable" });
    }
    timer = setTimeout(poll, interval);
  }

  void poll();
  return () => {
    controller.abort();
    clearTimeout(timer);
  };
}

// The gateway serves this module from its reserved path while the app is down.
if (typeof document !== "undefined") {
  const output = document.getElementById("ender-maintenance-progress");
  if (output) {
    const held = restoreStatusCapability();
    const submission = restoreUpdateSubmission();
    const show = progress => {
      output.hidden = false;
      output.textContent = progress.state === "job"
        ? "Version " + progress.job.targetVersion + " · " + phaseLabels[progress.job.phase]
        : progressMessages[progress.state];
    };
    const stopHeld = held && trackUpdateProgress(held, show);
    let observed = false;
    const stopCandidate = submission && trackUpdateProgress(submission.capability, progress => {
      if (progress.state === "job" && !observed) {
        observed = true;
        stopHeld?.();
        try { promoteStatusCapability(submission); } catch { /* This tab can still display the job. */ }
      }
      if (observed) show(progress);
      else if (!held) show({ state: submission.delivery ?? "unconfirmed" });
    });
    window.addEventListener("pagehide", () => { stopHeld?.(); stopCandidate?.(); }, { once: true });
  }
}
