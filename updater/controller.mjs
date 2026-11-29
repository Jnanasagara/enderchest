import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, opendir, realpath, unlink } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { DAY_MS, RETRY_MS, WARNING_MS, selectUpdate, updateDeadline } from "./policy.mjs";
import { clockMilliseconds, compareVersions, parseUtcTimestamp, verifyCatalog } from "./releases.mjs";
import { atomicWriteJson, enqueueRequest, isUuid, readJson, readRequest, syncDirectory, validateConfig } from "./state.mjs";

const MAX_HISTORY = 50;
const MAX_GRANTS = 8;
const GRANT_TTL = 3 * DAY_MS;
const MAX_QUEUE_SCAN = 256;
const MAX_STATE_BYTES = 64 * 1024 * 1024;
const MAX_CATALOG_ARCHIVE_BYTES = 2 * 1024 * 1024;
const MAX_TOTAL_ARCHIVE_BYTES = 64 * 1024 * 1024;
const MAX_OBSERVED_RELEASES = 4096;
const STEPS = Object.freeze({
  preflight: "pull", pull: "drain", drain: "backup", backup: "migrate",
  migrate: "startCandidate", startCandidate: "verify", verify: "commit",
  commit: "resume", rollback: "resume", resume: "completed",
});
const JOB_PHASES = new Set([...Object.keys(STEPS), "warning", "recovery-required"]);
const PUBLIC_FAILURE = "Update prerequisites could not be verified.";
const SOURCE_FAILURE = "The signed release catalog could not be verified.";
const SOURCE_LIMIT = "The signed release history has reached its storage limit.";
const CLOCK_FAILURE = "Automatic updates are paused until the system clock catches up.";
const RECOVERY_FAILURE = "Update recovery requires local attention.";

const iso = timestamp => new Date(timestamp).toISOString();
const digest = value => createHash("sha256").update(value).digest("hex");
const identifier = value => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
const dictionary = value => value !== null && typeof value === "object" && !Array.isArray(value);
const publishedText = value => value.replace(/[<>]/g, "").slice(0, 256);

async function prepareDirectories(paths) {
  const seen = new Set();
  for (const [kind, directory] of Object.entries(paths)) {
    await mkdir(directory, { recursive: true, mode: kind === "journal" ? 0o700 : 0o755 });
    const stat = await lstat(directory, { bigint: true });
    const identity = `${stat.dev}:${stat.ino}`;
    if (!stat.isDirectory() || await realpath(directory) !== directory || seen.has(identity)) {
      throw new Error("Invalid updater mount directory");
    }
    seen.add(identity);
  }
}

async function lockJournal(path) {
  const handle = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    // The inherited descriptor refers to the same open file description. The
    // parent retains its lock after flock exits, including across async ticks.
    await new Promise((resolve, reject) => {
      const child = spawn("flock", ["--exclusive", "--nonblock", "3"], {
        stdio: ["ignore", "ignore", "ignore", handle.fd],
      });
      child.once("error", reject);
      child.once("exit", code => code === 0 ? resolve() : reject(new Error("Updater journal lock unavailable")));
    });
    return handle;
  } catch (error) {
    await handle.close();
    throw new Error("Updater journal lock unavailable", { cause: error });
  }
}

async function catalogArchiveSize(directory) {
  let bytes = 0;
  let count = 0;
  for await (const entry of await opendir(directory)) {
    if (!entry.isFile() || ++count > 2 * MAX_OBSERVED_RELEASES) throw new Error("Invalid updater catalog archive");
    bytes += (await lstat(join(directory, entry.name))).size;
    if (bytes > MAX_TOTAL_ARCHIVE_BYTES) throw new Error("Updater catalog archive limit exceeded");
  }
  return bytes;
}

function newState(config) {
  return {
    format: 1, installationId: config.installationId, currentVersion: config.currentVersion,
    activeJob: null, history: [], observedReleases: {}, catalogEvidence: {},
    checkedAt: null, lastCheckAttempt: null, lastCheckError: null, maxClock: null,
    retryAfter: null, blockedAutomatic: {}, consumed: {},
  };
}

async function loadJournal(path, catalogs, config) {
  let state;
  try { state = await readJson(path, MAX_STATE_BYTES); } catch (error) {
    if (error.code === "ENOENT") return newState(config);
    throw error;
  }
  if (state?.format !== 1 || state.installationId !== config.installationId
    || !dictionary(state.observedReleases) || !dictionary(state.catalogEvidence)
    || !dictionary(state.blockedAutomatic) || !dictionary(state.consumed)
    || !Array.isArray(state.history) || state.history.length > MAX_HISTORY
    || [state.checkedAt, state.lastCheckAttempt, state.maxClock, state.retryAfter]
      .some(value => value !== null && !Number.isSafeInteger(value))
    || Object.keys(state.observedReleases).length > MAX_OBSERVED_RELEASES
    || Object.keys(state.catalogEvidence).length !== Object.keys(state.observedReleases).length) {
    throw new Error("Invalid updater journal");
  }
  compareVersions(state.currentVersion, state.currentVersion);
  const verified = new Map();
  for (const [version, release] of Object.entries(state.observedReleases)) {
    const key = state.catalogEvidence[version];
    if (!identifier(key)) throw new Error("Missing signed release provenance");
    if (!verified.has(key)) {
      const archive = await readJson(join(catalogs, key + ".json"), MAX_CATALOG_ARCHIVE_BYTES);
      const payload = Buffer.from(archive.payload, "base64");
      if (digest(payload) !== key) throw new Error("Invalid signed release provenance");
      const catalog = verifyCatalog(payload, archive.signature, config.trustedKeys, { now: archive.verifiedAt });
      verified.set(key, new Map(catalog.releases.map(record => [record.version, record])));
    }
    if (!isDeepStrictEqual(verified.get(key).get(version), release)) {
      throw new Error("Invalid signed release provenance");
    }
  }
  const job = state.activeJob;
  if (job !== null && (!isUuid(job?.id) || !JOB_PHASES.has(job.phase)
    || !Object.hasOwn(state.observedReleases, job.targetVersion)
    || (job.inFlight !== null && !Object.hasOwn(STEPS, job.inFlight))
    || (job.inFlight !== null && job.phase !== "recovery-required" && job.phase !== job.inFlight)
    || !Array.isArray(job.appliedMigrations) || typeof job.maintenance !== "boolean")) {
    throw new Error("Invalid active updater job");
  }
  return state;
}

function publicJob(job) {
  const { id, targetVersion, trigger, phase, createdAt, updatedAt, warningUntil, message } = job;
  return {
    id, targetVersion, trigger, phase, createdAt, updatedAt,
    ...(warningUntil && { warningUntil }),
    ...(message && { message }),
  };
}

function releaseChoices(state, config, now) {
  const releases = Object.values(state.observedReleases);
  const options = { currentVersion: state.currentVersion, updaterVersion: config.updaterVersion,
    platform: config.platform, now };
  const available = selectUpdate(releases, { ...options, automatic: false });
  const ready = selectUpdate(releases, { ...options, automatic: true });
  // Before any compatible release is due, show the earliest pending deadline.
  const automatic = ready ?? releases
    .filter(release => selectUpdate([release], { ...options, automatic: false }))
    .sort((a, b) => parseUtcTimestamp(a.publishedAt) - parseUtcTimestamp(b.publishedAt)
      || compareVersions(b.version, a.version))[0] ?? null;
  return { available, ready, automatic, options };
}

function makeSnapshot(state, config, now) {
  const { available, automatic } = releaseChoices(state, config, now);
  return {
    configured: true, installationId: config.installationId, currentVersion: state.currentVersion,
    checkedAt: state.checkedAt === null ? null : iso(state.checkedAt),
    lastCheckError: clockRegressed(state, now) ? CLOCK_FAILURE : state.lastCheckError,
    availableRelease: available && {
      version: available.version, notes: publishedText(available.notes),
      publishedAt: available.publishedAt, deadline: updateDeadline(available),
    },
    automaticRelease: automatic && { version: automatic.version, deadline: updateDeadline(automatic) },
    backupDirectory: config.backupDirectory.slice(0, 256),
    activeJob: state.activeJob && publicJob(state.activeJob),
    history: state.history.map(publicJob),
  };
}

function clockRegressed(state, now) {
  return state.maxClock !== null && state.maxClock - now > WARNING_MS;
}

function makeNotice(job) {
  return {
    maintenance: job?.maintenance ?? false,
    startsAt: job?.phase === "warning" ? job.warningUntil : null,
  };
}

function entriesForStatus(state) {
  return state.activeJob ? [state.activeJob, ...state.history] : state.history;
}

function liveGrants(job, now) {
  const live = grant => grant && parseUtcTimestamp(grant.expiresAt) > now;
  return [job.approvalGrant, ...job.watchGrants].filter(live);
}

function makeStatusAuth(state, now) {
  return Object.fromEntries(entriesForStatus(state)
    .map(job => [job.id, liveGrants(job, now)])
    .filter(([, grants]) => grants.length));
}

function queueReader(directory) {
  let scan;
  return {
    async read() {
      const requests = [];
      const consumed = [];
      scan ??= await opendir(directory);
      // Continue a bounded sweep on the next tick, even when ignored files
      // precede every valid entry in a large directory.
      for (let count = 0; count < MAX_QUEUE_SCAN; count++) {
        const entry = await scan.read();
        if (!entry) {
          await this.close();
          break;
        }
        const { name } = entry;
        if (!name.endsWith(".json") || entry.isDirectory()) continue;
        try {
          const stat = await lstat(join(directory, name), { bigint: true });
          // The publisher unlinks its temporary name after the exclusive
          // link. A poll during that window must leave the request alone.
          if (stat.nlink > 1n) continue;
          const request = await readRequest(directory, name);
          requests.push({ request, time: stat.mtimeNs });
        } catch (error) {
          if (["EIO", "EMFILE", "ENFILE", "EACCES", "EPERM"].includes(error.code)) throw error;
          consumed.push(name);
        }
      }
      requests.sort((a, b) => a.time < b.time ? -1 : Number(a.time > b.time));
      return { requests: requests.map(entry => entry.request), consumed };
    },
    async close() {
      await scan?.close();
      scan = null;
    },
  };
}

async function removeRequests(dir, names) {
  for (const name of names) {
    try { await unlink(join(dir, name)); } catch (error) {
      if (error.code !== "ENOENT" && error.code !== "EISDIR") throw error;
    }
  }
  if (names.length) await syncDirectory(dir);
}

function makeJob({ id, actorUserId, targetVersion, trigger, previousVersion, now, statusTokenHash }) {
  return {
    id, previousVersion, targetVersion, actorUserId, trigger, phase: "preflight",
    createdAt: iso(now), updatedAt: iso(now), warningUntil: null, message: null,
    inFlight: null, reconciling: false, maintenance: false, backup: null, appliedMigrations: [],
    rollbackWasMutating: false, rolledBack: false, approvalGrant: statusTokenHash
      ? { hash: statusTokenHash, expiresAt: iso(now + GRANT_TTL) } : null,
    watchGrants: [],
  };
}

function grantWatch(state, request, now) {
  const job = entriesForStatus(state).find(entry => entry.id === request.targetJobId);
  if (!job || liveGrants(job, now).some(grant => grant.hash === request.statusTokenHash)) return;
  const limit = MAX_GRANTS - Number(Boolean(job.approvalGrant));
  job.watchGrants = job.watchGrants.filter(grant => parseUtcTimestamp(grant.expiresAt) > now);
  job.watchGrants.push({ hash: request.statusTokenHash, expiresAt: iso(now + GRANT_TTL) });
  job.watchGrants = job.watchGrants.slice(-limit);
}

function recordOutcome(state, job, phase, now, message = null) {
  job.phase = phase;
  job.updatedAt = iso(now);
  job.message = message;
  state.history = [job, ...state.history].slice(0, MAX_HISTORY);
}

function acceptStepResult(job, step, result, release) {
  if (step === "backup") {
    try {
      const encoded = JSON.stringify(result);
      if (!encoded || Buffer.byteLength(encoded) > 256 * 1024) return false;
      const backup = JSON.parse(encoded);
      if (!dictionary(backup) || backup.verified !== true) return false;
      job.backup = backup;
    } catch { return false; }
  }
  if (step === "migrate") {
    const names = new Set(release.migrations.map(migration => migration.name));
    if (!Array.isArray(result?.appliedMigrations)
      || new Set(result.appliedMigrations).size !== result.appliedMigrations.length
      || !result.appliedMigrations.every(name => names.has(name))) return false;
    job.appliedMigrations = [...result.appliedMigrations];
  }
  return true;
}

export async function createController(input, { engine, clock = Date.now, fetchCatalog }) {
  const config = validateConfig(structuredClone(input));
  if (!engine || [...Object.keys(STEPS), "reconcile"].some(step => typeof engine[step] !== "function")
    || typeof fetchCatalog !== "function") throw new Error("Updater dependencies are incomplete");
  const { requests, journal, status } = config.paths;
  await prepareDirectories(config.paths);
  const lock = await lockJournal(journal);
  try {
    const catalogs = join(journal, "catalogs");
    await mkdir(catalogs, { mode: 0o700, recursive: true });
    if (!(await lstat(catalogs)).isDirectory()) throw new Error("Invalid updater catalog archive");
    let archiveBytes = await catalogArchiveSize(catalogs);

    const statePath = join(journal, "state.json");
    const state = await loadJournal(statePath, catalogs, config);
    const queueReaderForTick = queueReader(requests);
    const published = new Map();
    let reconcile = state.activeJob !== null;
    let refreshOnOpen = true;
    let running;
    let closing;
    let failure;
    const checkInterval = DAY_MS + parseInt(config.installationId.slice(0, 8), 16) % (2 * RETRY_MS) - RETRY_MS;
    const currentTime = () => clockMilliseconds(clock());
    function observeClock() {
      const now = currentTime();
      state.maxClock = Math.max(state.maxClock ?? now, now);
      return now;
    }

    async function writeJournal() {
      const data = JSON.stringify(state);
      if (Buffer.byteLength(data) >= MAX_STATE_BYTES) throw new Error("Updater journal limit exceeded");
      if (published.get(statePath) === data) return;
      await atomicWriteJson(statePath, state);
      published.set(statePath, data);
    }

    async function publish(name, value) {
      if (isDeepStrictEqual(published.get(name), value)) return;
      await atomicWriteJson(join(status, name), value, 0o644);
      published.set(name, value);
    }

    async function save(now) {
      await writeJournal();
      // Publish the fail-closed notice before taking any maintenance step.
      await publish("public-notice.json", makeNotice(state.activeJob));
      await publish("status-auth.json", makeStatusAuth(state, now));
      await publish("snapshot.json", makeSnapshot(state, config, now));
    }

    async function refresh(now) {
      state.lastCheckAttempt = now;
      state.lastCheckError = SOURCE_FAILURE;
      await writeJournal();
      let catalog;
      let payload;
      let signature;
      let verifiedAt;
      try {
        const fetched = await fetchCatalog();
        verifiedAt = observeClock();
        if (!(fetched.payload instanceof Uint8Array || fetched.payload instanceof ArrayBuffer)
          || fetched.payload.byteLength > 1024 * 1024) throw new Error("Invalid release payload");
        payload = Buffer.from(new Uint8Array(fetched.payload));
        signature = structuredClone(fetched.signature);
        catalog = verifyCatalog(payload, signature, config.trustedKeys, { now: verifiedAt, observedReleases: state.observedReleases });
      } catch {
        state.lastCheckAttempt = observeClock();
        return false;
      }
      const additions = catalog.releases.filter(release => !Object.hasOwn(state.observedReleases, release.version));
      if (additions.length) {
        const key = digest(payload);
        const archivePath = join(catalogs, key + ".json");
        const archive = {
          payload: payload.toString("base64"), signature, verifiedAt,
        };
        const size = Buffer.byteLength(JSON.stringify(archive)) + 1;
        if (archiveBytes + size > MAX_TOTAL_ARCHIVE_BYTES
          || Object.keys(state.observedReleases).length + additions.length > MAX_OBSERVED_RELEASES) {
          state.lastCheckError = SOURCE_LIMIT;
          state.lastCheckAttempt = verifiedAt;
          return false;
        }
        let replaced = 0;
        try { replaced = (await lstat(archivePath)).size; } catch (error) {
          if (error.code !== "ENOENT") throw error;
        }
        await atomicWriteJson(archivePath, archive);
        archiveBytes += size - replaced;
        for (const release of additions) {
          state.observedReleases[release.version] = release;
          state.catalogEvidence[release.version] = key;
        }
      }
      state.checkedAt = verifiedAt;
      state.lastCheckAttempt = verifiedAt;
      state.lastCheckError = null;
      return true;
    }

    function finish(job, phase, now, message) {
      recordOutcome(state, job, phase, now, message);
      state.activeJob = null;
    }

    function failBeforeMutation(job, now) {
      state.retryAfter = now + RETRY_MS;
      finish(job, "failed", now, PUBLIC_FAILURE);
    }

    function requireRecovery(job, now) {
      job.phase = "recovery-required";
      job.updatedAt = iso(now);
      job.message = RECOVERY_FAILURE;
      job.reconciling = false;
      job.maintenance = true;
    }

    function completeStep(job, step, now) {
      job.inFlight = null;
      job.reconciling = false;
      job.updatedAt = iso(now);
      if (step === "pull" && job.trigger === "deadline") {
        job.phase = "warning";
        job.warningUntil = iso(now + WARNING_MS);
        return;
      }
      if (step === "commit") state.currentVersion = job.targetVersion;
      if (step === "rollback") job.rolledBack = true;
      if (step === "resume") {
        if (!job.rolledBack) finish(job, "completed", now);
        else {
          if (job.rollbackWasMutating) state.blockedAutomatic[job.targetVersion] = true;
          else state.retryAfter = now + RETRY_MS;
          finish(job, "rolled-back", now, "The previous version was restored.");
        }
        return;
      }
      job.phase = STEPS[step];
      if (job.phase === "drain") job.maintenance = true;
    }

    async function reconcileJob(job, release, now) {
      job.reconciling = true;
      await save(now);
      let proof;
      try { proof = await engine.reconcile(structuredClone(job)); } catch { /* Ambiguous. */ }
      now = observeClock();
      if (proof?.action === "continue" && job.inFlight === null) {
        job.reconciling = false;
      } else if (proof?.action === "completed" && job.inFlight !== null && proof.step === job.inFlight
        && acceptStepResult(job, proof.step, proof.result, release)) {
        completeStep(job, proof.step, now);
      } else if (proof?.action === "rollback" && state.currentVersion === job.previousVersion
        && job.appliedMigrations.length === 0 && job.phase !== "rollback" && job.phase !== "resume") {
        job.rollbackWasMutating = ["migrate", "startCandidate", "verify", "commit"].includes(job.phase);
        job.inFlight = null;
        job.reconciling = false;
        job.phase = "rollback";
        job.maintenance = true;
      } else {
        requireRecovery(job, now);
      }
      await save(now);
    }

    async function advance(job, now) {
      if (job.phase === "recovery-required") return;
      const release = state.observedReleases[job.targetVersion];
      if (reconcile || job.inFlight !== null) {
        reconcile = false;
        await reconcileJob(job, release, now);
        return;
      }
      if (job.phase === "warning") {
        if (clockRegressed(state, now) || now < parseUtcTimestamp(job.warningUntil)) return;
        job.phase = "drain";
        job.updatedAt = iso(now);
        job.maintenance = true;
        await save(now);
        return;
      }
      const step = job.phase;
      if (job.trigger === "deadline" && !job.maintenance && clockRegressed(state, now)) return;
      job.inFlight = step;
      await save(now);
      let succeeded = false;
      try {
        const result = await engine[step](structuredClone(job), structuredClone(release));
        succeeded = acceptStepResult(job, step, result, release);
      } catch { /* The reconciler decides how to handle uncertainty. */ }
      const finishedAt = observeClock();
      if (succeeded) completeStep(job, step, finishedAt);
      else if (step === "preflight" || step === "pull") failBeforeMutation(job, finishedAt);
      await save(finishedAt);
    }

    async function tickOnce() {
      let now = observeClock();
      const initialJob = state.activeJob;
      const queue = await queueReaderForTick.read();
      const pending = queue.requests.filter(request => !Object.hasOwn(state.consumed, request.jobId));
      const manual = pending.some(request => request.command === "check"
        || (request.command === "install" && !initialJob));
      const sourceRetryDue = !state.lastCheckError || state.lastCheckAttempt === null
        || now - state.lastCheckAttempt >= RETRY_MS;
      const canStart = () => !initialJob && !clockRegressed(state, now)
        && (state.retryAfter === null || now >= state.retryAfter);
      const { ready } = releaseChoices(state, config, now);
      const deadlineDue = canStart() && ready && !state.blockedAutomatic[ready.version];
      const dueForRefresh = sourceRetryDue && (refreshOnOpen || state.lastCheckError
        || state.lastCheckAttempt === null || now - state.lastCheckAttempt >= checkInterval || deadlineDue);
      const fresh = manual || (!initialJob && dueForRefresh) ? await refresh(now) : false;
      now = observeClock();
      if (!initialJob) refreshOnOpen = false;

      for (const request of pending) {
        state.consumed[request.jobId] = true;
        if (request.command === "watch") {
          grantWatch(state, request, now);
          continue;
        }
        if (request.command !== "install") continue;
        const job = makeJob({ id: request.jobId, actorUserId: request.actorUserId, targetVersion: request.targetVersion,
          trigger: "administrator", previousVersion: state.currentVersion, now, statusTokenHash: request.statusTokenHash });
        const candidate = state.observedReleases[request.targetVersion];
        const { options } = releaseChoices(state, config, now);
        if (state.activeJob || !fresh || !candidate || !selectUpdate([candidate], { ...options, automatic: false })) {
          recordOutcome(state, job, "failed", now, state.activeJob ? "Another update is already in progress." : PUBLIC_FAILURE);
        } else {
          state.activeJob = job;
        }
      }

      if (canStart() && !state.activeJob && fresh) {
        const { ready: target } = releaseChoices(state, config, now);
        if (target && !state.blockedAutomatic[target.version]) {
          state.activeJob = makeJob({ id: randomUUID(), targetVersion: target.version, trigger: "deadline",
            previousVersion: state.currentVersion, now });
        }
      }

      // A nonce is durable before its queue entry can be removed. If the
      // process stops between these operations, the next tick ignores it.
      await save(now);
      await removeRequests(requests, [...queue.consumed, ...queue.requests.map(request => request.jobId + ".json")]);
      if (initialJob) await advance(initialJob, now);
      return makeSnapshot(state, config, currentTime());
    }

    await save(observeClock());
    return {
      tick() {
        if (closing || failure) return Promise.reject(failure ?? new Error("Updater is closed"));
        running ??= tickOnce().catch(error => { failure = error; throw error; }).finally(() => { running = null; });
        return running;
      },
      async snapshot() {
        return readJson(join(status, "snapshot.json"), MAX_STATE_BYTES);
      },
      async submit(request) {
        if (closing || failure) throw failure ?? new Error("Updater is closed");
        await enqueueRequest(requests, request);
      },
      close() {
        closing ??= (async () => {
          try { await running; } catch { /* The tick reports its own failure. */ }
          try { await queueReaderForTick.close(); } finally { await lock.close(); }
        })();
        return closing;
      },
    };
  } catch (error) {
    await lock.close();
    throw error;
  }
}

export async function runController(config, { signal, pollInterval = 1000, ...dependencies }) {
  const controller = await createController(config, dependencies);
  try {
    while (!signal?.aborted) {
      await controller.tick();
      try { await delay(pollInterval, undefined, { signal }); } catch (error) {
        if (!signal?.aborted) throw error;
      }
    }
  } finally {
    await controller.close();
  }
}
