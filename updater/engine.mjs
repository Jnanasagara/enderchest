import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { hostname } from "node:os";
import { lstat, open, realpath, unlink } from "node:fs/promises";
import { join, posix, relative } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { createVerifiedBackup, ensureBackupSpace, freeBytes, openGarage, probeGarage,
  summarizeObjects, verifyBackup } from "./backup.mjs";
import { CONTAINER_ID, DockerClient, IMAGE_ID, IMAGE_REFERENCE } from "./docker.mjs";
import { INSTALLATION_LABEL, JOB_LABEL, MANUAL_BACKUP_COMMAND, MANUAL_BACKUP_FILE, assertImageStore, assertRegistered,
  containerEnv, manualBackupName, replacementSpec, requireMount, requireReadOnlyPath, validateRegistration, validateRoleMounts } from "./engine-registration.mjs";
import { assertMigration, databaseFreeBytes, databaseSettings, databaseSize, dumpDatabase, migrationLedger, migrationResult,
  migrationSpec, verifyUpgradePath, waitForMigration } from "./engine-migrations.mjs";
import { atomicWriteJson, isUuid, readJson, syncDirectory } from "./state.mjs";

const VERSION_LABEL = "org.opencontainers.image.version";
const GATEWAY = "http://gateway:9001";
const APP_HEALTH = "http://app:3000/api/db/health";
const APP_COMMAND = ["node", "/app/node_modules/next/dist/bin/next", "start"];
const MINIMUM_IMAGE_SPACE = 1024n ** 3n;
const PRIVATE_RESERVE = 64n * 1024n ** 2n;
const STORAGE_RESERVE = 32n * 1024n ** 2n;
const EVIDENCE_LIMIT = 4 * 1024 * 1024;
const STABLE = /^[0-9]+\.[0-9]+\.[0-9]+$/;
const STATIC = ["worker", "gateway", "postgres", "garage"];
const MUTABLE = ["app", "cleanup"];
const PRIVATE_ALIASES = new Set(["app", "gateway", "postgres", "garage"]);

const matchSelection = (a, b) => a.installationId === b.installationId && a.format === b.format
  && a.version === b.version && a.image === b.image;
const running = container => container?.State?.Running === true && !container.State.Paused && !container.State.Restarting;
const stopped = container => container?.State?.Running === false && ["exited", "created"].includes(container.State.Status);
const healthy = container => running(container) && container.State.Health?.Status === "healthy";
const hasHostPorts = container => Object.values(container.HostConfig.PortBindings ?? {}).some(value => value?.length)
  || Object.values(container.NetworkSettings.Ports ?? {}).some(value => value?.some(port => port.HostPort));
const mountMatches = (a, b) => a.Type === b.Type && a.Source === b.Source && a.Name === b.Name;

async function localJson(address, { fetcher, signal, ...options }) {
  const timeout = AbortSignal.timeout(5000);
  const request = await fetcher(address, { ...options, redirect: "error",
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  if (!request.ok || !request.body) {
    await request.body?.cancel();
    throw new Error("Managed service probe failed");
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of request.body) {
    size += chunk.length;
    if (size > 4096) throw new Error("Managed service probe response exceeded its limit");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

async function directory(path) {
  if (await realpath(path) !== path || !(await lstat(path)).isDirectory()) throw new Error("Managed storage is unavailable");
}

function assertAlias(container, network, alias) {
  if (!container.NetworkSettings.Networks[network]?.Aliases?.includes(alias)) {
    throw new Error("Managed service DNS alias is unavailable");
  }
}

function assertInternal(container) {
  if (hasHostPorts(container) || container.HostConfig.PublishAllPorts || container.HostConfig.Privileged
    || ["host", "none", "default", "bridge"].includes(container.HostConfig.NetworkMode)
    || container.HostConfig.NetworkMode?.startsWith("container:")) throw new Error("Managed service must stay internal");
}

function assertAppFamily(container) {
  assertInternal(container);
  if (container.HostConfig.AutoRemove
    || !["unless-stopped", "no", ""].includes(container.HostConfig.RestartPolicy?.Name ?? "")) {
    throw new Error("Unsupported managed application runtime");
  }
}

export function createEngine(config, {
  signal, docker = new DockerClient({ signal }), fetcher = fetch, storeFactory = openGarage,
  workerHostname = hostname(), drainTimeout = 120_000, appHealthTimeout = 120_000,
} = {}) {
  const engine = validateRegistration(config.engine);
  const { installationId, platform } = config;
  const selectionPath = join(engine.selectionRoot, "selection.json");
  const evidencePath = join(config.paths.journal, "engine-job.json");
  const manualPath = join(config.paths.journal, MANUAL_BACKUP_FILE);
  const heldName = (role, id) => "enderchest-hold-" + engine.services[role].name + "-" + id;
  const runnerName = id => "enderchest-migrate-" + installationId + "-" + id;
  const service = async (role, name = engine.services[role].name) =>
    assertRegistered(await docker.container(name), role, engine, installationId, { name });
  const selected = async () => {
    try {
      const value = await readJson(selectionPath, 4096);
      if (value?.format !== 1 || value.installationId !== installationId || !STABLE.test(value.version)
        || !IMAGE_REFERENCE.test(value.image) || Object.keys(value).length !== 4
        || (value.version === config.currentVersion && value.image !== engine.initialImage)) throw new Error("Invalid installed image selection");
      return value;
    } catch (error) {
      if (error.code === "ENOENT") throw new Error("Durable image selection is missing");
      throw error;
    }
  };

  function assertJob(job, release) {
    if (!isUuid(job?.id) || !STABLE.test(job.previousVersion) || !STABLE.test(job.targetVersion)
      || (release && (release.version !== job.targetVersion || !IMAGE_REFERENCE.test(release.image)
        || !release.platforms.includes(platform) || release.objectFormat !== "garage-v1"))) {
      throw new Error("Invalid updater job identity");
    }
  }

  async function record(job, release) {
    assertJob(job, release);
    const value = await readJson(evidencePath, EVIDENCE_LIMIT);
    if (value?.format !== 1 || value.jobId !== job.id || value.installationId !== installationId
      || value.previous?.version !== job.previousVersion || !IMAGE_REFERENCE.test(value.previous?.image)
      || value.target?.version !== job.targetVersion || !IMAGE_REFERENCE.test(value.target?.image)
      || !IMAGE_ID.test(value.oldImageId)
      || MUTABLE.some(role => !CONTAINER_ID.test(value.old?.[role]) || !value.runtime?.[role]
        || value.networkIds?.[role]?.[engine.network.name] !== engine.network.id)
      || !Array.isArray(value.migrations) || !Array.isArray(value.ledger?.rows)
      || (release && (release.image !== value.target.image || !isDeepStrictEqual(orderedMigrations(release), value.migrations)))) {
      throw new Error("Updater engine evidence did not match the active job");
    }
    return value;
  }

  const save = value => atomicWriteJson(evidencePath, value);
  const orderedMigrations = release => [...release.migrations].sort(
    (a, b) => a.name < b.name ? -1 : a.name === b.name ? 0 : 1);

  async function image(selection, versionLabel) {
    if (!IMAGE_REFERENCE.test(selection.image)) throw new Error("Expected a registered immutable image");
    const current = await docker.image(selection.image);
    const [os, arch, variant] = platform.split("/");
    if (!IMAGE_ID.test(current?.Id) || !current.RepoDigests?.includes(selection.image)
      || current.Os !== os || current.Architecture !== arch || (variant && current.Variant !== variant)
      || !Number.isSafeInteger(current.Size) || current.Size <= 0
      || (versionLabel && current.Config?.Labels?.[VERSION_LABEL] !== selection.version)) {
      throw new Error("Installed image digest, version or platform did not match");
    }
    return current;
  }

  function selfMatches(container) {
    return /^[a-f0-9]{12,64}$/.test(workerHostname) && container.Id.startsWith(workerHostname)
      && container.Config.Hostname === workerHostname && running(container);
  }

  async function assertManualWorker(worker) {
    const name = manualBackupName(engine.services.worker.name);
    const manual = await docker.container(name);
    if (!stopped(worker) || !manual || !selfMatches(manual)
      || !isDeepStrictEqual(manual.Config.Cmd, MANUAL_BACKUP_COMMAND)
      || !["", "no"].includes(manual.HostConfig.RestartPolicy?.Name)
      || manual.HostConfig.AutoRemove) throw new Error("Registered local backup worker is unavailable");
    const comparable = {
      ...manual, Config: { ...manual.Config, Cmd: worker.Config.Cmd },
      HostConfig: { ...manual.HostConfig, RestartPolicy: worker.HostConfig.RestartPolicy, AutoRemove: worker.HostConfig.AutoRemove },
    };
    assertRegistered(comparable, "worker", engine, installationId, { name });
  }

  async function verifyNetworkAliases(network, known) {
    const attachments = Object.entries(network.Containers ?? {});
    if (attachments.length > 64) throw new Error("Managed network membership is uncertain");
    for (const [id, attached] of attachments) {
      if (known.has(id)) continue;
      if (!CONTAINER_ID.test(id)) throw new Error("Managed network membership is invalid");
      const container = await docker.container(id);
      const endpoint = container?.NetworkSettings?.Networks?.[engine.network.name];
      if (container?.Id !== id || endpoint?.NetworkID !== engine.network.id) {
        throw new Error("Managed network membership changed");
      }
      const names = [attached.Name, ...(endpoint.Aliases ?? []), ...(endpoint.DNSNames ?? [])];
      if (names.some(name => typeof name === "string" && PRIVATE_ALIASES.has(name.toLowerCase()))) {
        throw new Error("Another container uses a managed service alias");
      }
    }
  }

  async function assertStorage() {
    let handle;
    try {
      await directory(engine.backup.storageRoot);
      handle = await open(join(engine.backup.storageRoot, ".enderchest-storage-id"),
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const stat = await handle.stat();
      if (!stat.isFile() || stat.nlink !== 1 || stat.size < 32 || stat.size > 34) throw new Error("Invalid marker file");
      const bytes = Buffer.alloc(35);
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
      const expected = engine.backup.storageId;
      const actual = bytes.subarray(0, bytesRead).toString("latin1");
      if (bytesRead !== stat.size || ![expected, expected + "\n", expected + "\r\n"].includes(actual)) {
        throw new Error("Marker does not match");
      }
    } catch (error) {
      throw new Error("Registered object storage identity could not be verified", { cause: error });
    } finally {
      await handle?.close();
    }
  }

  async function checkRoleMounts(container, rules, dockerSocketSource) {
    validateRoleMounts(container, rules, dockerSocketSource);
    await Promise.all(container.Mounts.filter(mount => mount.Type === "volume").map(async mount => {
      // Container inspect shows the resolved attachment, even when the volume
      // object itself maps that mountpoint to another filesystem or host path.
      const volume = await docker.json("GET", "/volumes/" + encodeURIComponent(mount.Name));
      const options = volume?.Options;
      const plain = options === null || (options && typeof options === "object"
        && !Array.isArray(options) && Object.keys(options).length === 0);
      if (volume?.Name !== mount.Name || volume.Driver !== "local" || volume.Scope !== "local"
        || volume.Mountpoint !== mount.Source || !plain) {
        throw new Error("Managed app and gateway require a plain, isolated Docker volume");
      }
    }));
  }

  async function checkGatewayMounts(gateway, worker, status) {
    const env = containerEnv(gateway);
    const secret = requireReadOnlyPath(worker, engine.gatewaySecretFile);
    const secretSource = posix.resolve(secret.Source, relative(secret.Destination, engine.gatewaySecretFile));
    const gatewayState = env.get("ENDER_UPDATE_GATEWAY_STATE_ROOT") ?? "/var/lib/enderchest/gateway";
    const gatewayStatus = env.get("ENDER_UPDATE_STATUS_ROOT") ?? "/var/lib/enderchest/status";
    const gatewaySecret = env.get("ENDER_UPDATE_CONTROL_SECRET_FILE") ?? "/run/secrets/enderchest-gateway-control";
    if (new Set([gatewayState, gatewayStatus, gatewaySecret]).size !== 3) throw new Error("Gateway role mounts overlap");
    await checkRoleMounts(gateway, {
      [gatewayStatus]: { writable: false, source: status },
      [gatewayState]: { writable: true },
      [gatewaySecret]: {
        writable: false, source: { Type: "bind", Source: secretSource },
      },
    }, worker.Mounts.find(mount => mount.Destination === "/var/run/docker.sock")?.Source);
    const privateMount = gateway.Mounts.find(item => item.Destination === gatewayState);
    if (privateMount && privateMount.Type !== "volume") {
      throw new Error("Gateway private state requires a managed volume");
    }
  }

  async function context({ manual = false } = {}) {
    const [info, version, network] = await Promise.all([docker.info(), docker.version(), docker.network(engine.network.id)]);
    const [os, arch] = platform.split("/");
    if (info?.ID !== engine.dockerId || version?.Os !== os || version.Arch !== arch
      || network?.Id !== engine.network.id || network.Name !== engine.network.name
      || network.Driver !== "bridge" || network.Scope !== "local"
      || network.Labels?.[INSTALLATION_LABEL] !== installationId
      || network.Labels["com.docker.compose.project"] !== engine.project) {
      throw new Error("Managed Docker Engine or network identity did not match");
    }
    const [worker, gateway, postgres, garage] = await Promise.all(STATIC.map(role => service(role)));
    assertImageStore(info, worker, engine.imageStore);
    if (manual) await assertManualWorker(worker);
    else if (!selfMatches(worker)) throw new Error("Registered updater worker is not running here");
    if (!running(gateway) || !healthy(postgres) || !healthy(garage)) {
      throw new Error("Registered services are unavailable");
    }
    for (const [container, alias] of [[gateway, "gateway"], [postgres, "postgres"], [garage, "garage"]]) {
      assertAlias(container, engine.network.name, alias);
    }
    const known = new Set([gateway.Id, postgres.Id, garage.Id, worker.Id]);
    const app = await docker.container(engine.services.app.name);
    if (running(app)) known.add(assertRegistered(app, "app", engine, installationId).Id);
    await verifyNetworkAliases(network, known);
    assertInternal(postgres);
    assertInternal(garage);
    const publishedGatewayPorts = Object.keys(gateway.HostConfig.PortBindings ?? {});
    if (publishedGatewayPorts.some(port => port !== "3000/tcp") || gateway.HostConfig.PublishAllPorts) {
      throw new Error("Gateway control listener must stay internal");
    }
    requireMount(postgres, "/var/lib/postgresql/data", true);
    const garageMount = requireMount(garage, "/var/lib/garage/data", true);
    requireMount(garage, "/var/lib/garage/meta", true);
    const source = requireMount(worker, engine.backup.storageRoot, false);
    const backup = requireMount(worker, engine.backup.root, true);
    if (!mountMatches(source, garageMount) || mountMatches(source, backup)) throw new Error("Registered storage mount did not match");
    const writable = [backup];
    const state = Object.fromEntries(Object.entries(config.paths).map(([key, path]) => [
      key, requireMount(worker, path, true),
    ]));
    for (const mount of [...Object.values(state), requireMount(worker, engine.selectionRoot, true)]) {
      if ([source, ...writable].some(candidate => mountMatches(candidate, mount))) throw new Error("Updater state and data mounts overlap");
      writable.push(mount);
    }
    for (const { path } of engine.backup.configuration) requireReadOnlyPath(worker, path);
    requireReadOnlyPath(worker, engine.gatewaySecretFile);
    await checkGatewayMounts(gateway, worker, state.status);
    await Promise.all([directory(engine.backup.root), assertStorage(), directory(engine.selectionRoot)]);
    const dockerSocketSource = worker.Mounts.find(mount => mount.Destination === "/var/run/docker.sock")?.Source;
    return { postgres, garage, source, backup, state, dockerSocketSource };
  }

  async function appSettings(context, app) {
    assertAppFamily(app);
    await checkRoleMounts(app, {
      "/status/storage": { writable: false, source: context.source },
      "/status/backups": { writable: false, source: context.backup },
      [config.paths.requests]: { writable: true, source: context.state.requests },
      [config.paths.status]: { writable: false, source: context.state.status },
    }, context.dockerSocketSource);
    if (app.HostConfig.Init !== true || !isDeepStrictEqual(app.Config.Cmd, APP_COMMAND)) {
      throw new Error("Managed app needs a graceful direct start command");
    }
    assertAlias(app, engine.network.name, "app");
    const mount = requireMount(app, "/status/storage", false);
    if (!mountMatches(context.source, mount)) throw new Error("Registered app storage mount did not match");
    const env = containerEnv(app);
    const db = databaseSettings(env, context.postgres);
    const garage = containerEnv(context.garage);
    if (env.get("S3_ENDPOINT") !== "http://garage:3900" || env.get("S3_REGION") !== "garage"
      || Object.entries({ S3_BUCKET: "GARAGE_DEFAULT_BUCKET", S3_ACCESS_KEY_ID: "GARAGE_DEFAULT_ACCESS_KEY",
        S3_SECRET_ACCESS_KEY: "GARAGE_DEFAULT_SECRET_KEY" })
        .some(([key, original]) => !env.get(key) || env.get(key) !== garage.get(original))) {
      throw new Error("Registered app object storage did not match");
    }
    return { db, env };
  }

  function validateCleanup(cleanup) {
    assertAppFamily(cleanup);
    validateRoleMounts(cleanup, {});
    if (cleanup.HostConfig.Init !== true || containerEnv(cleanup).get("ENDER_CLEANUP_ORIGIN") !== "http://gateway:3000"
      || !isDeepStrictEqual(cleanup.Config.Cmd, ["node", "/app/scripts/cleanup.mjs"])) {
      throw new Error("Managed cleanup must use the registered gateway");
    }
  }

  async function gate(enable = false) {
    if (await realpath(engine.gatewaySecretFile) !== engine.gatewaySecretFile) throw new Error("Invalid gateway control file");
    const handle = await open(engine.gatewaySecretFile, "r");
    let secret;
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.nlink !== 1 || stat.size < 64 || stat.size > 65) throw new Error("Invalid gateway control secret");
      const bytes = Buffer.alloc(66);
      const { bytesRead } = await handle.read(bytes);
      secret = bytes.subarray(0, bytesRead).toString("ascii").trim();
    } finally {
      await handle.close();
    }
    if (!/^[0-9a-f]{64}$/.test(secret)) throw new Error("Invalid gateway control secret");
    const state = await localJson(GATEWAY + (enable ? "/maintenance" : "/drain"), {
      fetcher, signal, method: enable ? "POST" : "GET",
      headers: { authorization: "Bearer " + secret, "content-type": "application/json" },
      ...(enable ? { body: JSON.stringify({ enabled: true }) } : {}),
    });
    if (state?.maintenance !== true || state.uncertain !== false
      || !Number.isSafeInteger(state.activeRequests) || state.activeRequests < 0) {
      throw new Error("Updater gateway quiescence is uncertain");
    }
    return state.activeRequests;
  }

  async function wait(probe, timeout, message) {
    const expires = performance.now() + timeout;
    for (;;) {
      signal?.throwIfAborted();
      if (await probe()) return;
      const remaining = expires - performance.now();
      if (remaining <= 0) throw new Error(message);
      await delay(Math.min(250, remaining), undefined, { signal });
    }
  }

  async function originals(evidence) {
    return Object.fromEntries(await Promise.all(MUTABLE.map(async role => {
      const old = await docker.container(evidence.old[role]);
      const main = engine.services[role].name;
      const retained = heldName(role, evidence.jobId);
      const original = assertRegistered(old, role, engine, installationId, { name: old?.Name === "/" + main ? main : retained });
      if (original.Id !== evidence.old[role] || original.Image !== evidence.oldImageId
        || original.Config.Image !== evidence.previous.image) throw new Error("Retained image or container differed");
      return [role, original];
    })));
  }

  async function oldAtRegisteredNames(evidence) {
    const old = await originals(evidence);
    for (const role of MUTABLE) {
      if (old[role].Name !== "/" + engine.services[role].name) throw new Error("Old container moved before quiescence");
    }
    return old;
  }

  async function assertQuiescent(evidence) {
    await assertStorage();
    const old = await oldAtRegisteredNames(evidence);
    if (!stopped(old.app) || old.app.State.ExitCode === 137 || !stopped(old.cleanup) || await gate() !== 0) {
      throw new Error("App or cleanup remained active during maintenance");
    }
    return old;
  }

  function checkOldImage(old, expectedId, reference) {
    for (const role of MUTABLE) {
      if (old[role].Image !== expectedId || old[role].Config.Image !== reference) {
        throw new Error("Managed container image differs from its durable selection");
      }
    }
  }

  async function waitApp(app) {
    await wait(async () => {
      const current = await service("app");
      if (current.Id !== app.Id || current.Image !== app.Image) throw new Error("Managed app changed during health check");
      if (!healthy(current)) return false;
      try { return (await localJson(APP_HEALTH, { fetcher, signal }))?.ok === true; }
      catch { return false; }
    }, appHealthTimeout, "Candidate application did not become healthy");
  }

  async function ensureImageSpace(required) {
    const paths = engine.imageStore.filesystems.flatMap(({ target, directories }) => [
      target, ...directories.map(path => join(target, path)),
    ]);
    const spaces = await Promise.all(paths.map(async path => {
      try {
        await directory(path);
        return await freeBytes(path);
      } catch (error) {
        throw new Error("Registered Docker image store structure is unavailable", { cause: error });
      }
    }));
    if (spaces.some(bytes => bytes < required)) throw new Error("Insufficient registered Docker image store space");
  }

  function imageBudget(previousImage) {
    const estimate = 2n * BigInt(previousImage.Size);
    return (estimate > MINIMUM_IMAGE_SPACE ? estimate : MINIMUM_IMAGE_SPACE) + PRIVATE_RESERVE;
  }

  async function capacity(ctx, db, store, imageBytes = 0n) {
    if (imageBytes) await ensureImageSpace(imageBytes);
    const [objects, databaseBytes, freeStorage, freeJournal, freeDatabase, freeSelection, freeStatus] = await Promise.all([
      summarizeObjects(store), databaseSize(docker, ctx.postgres, db),
      freeBytes(engine.backup.storageRoot), freeBytes(config.paths.journal), databaseFreeBytes(docker, ctx.postgres),
      freeBytes(engine.selectionRoot), freeBytes(config.paths.status),
    ]);
    if (freeStorage < STORAGE_RESERVE || freeJournal < PRIVATE_RESERVE
      || freeSelection < PRIVATE_RESERVE || freeStatus < PRIVATE_RESERVE || freeDatabase < databaseBytes + PRIVATE_RESERVE) {
      throw new Error("Insufficient managed filesystem space");
    }
    return ensureBackupSpace(engine.backup.root, { ...objects, databaseBytes });
  }

  const withStore = async (env, operation) => {
    const store = storeFactory(env, signal);
    try { return await operation(store); } finally { store.close(); }
  };
  const backupOptions = evidence => ({
    root: engine.backup.root, installationId, jobId: evidence.jobId, selection: evidence.previous,
  });

  async function targetImage(evidence) {
    const target = await image(evidence.target, true);
    // Changing image-declared volumes can create anonymous storage at container creation.
    if (Object.keys(target.Config?.Volumes ?? {}).some(path =>
      !Object.hasOwn(evidence.runtime.app.Volumes ?? {}, path) || !Object.hasOwn(evidence.runtime.cleanup.Volumes ?? {}, path))) {
      throw new Error("Target image declares unregistered storage");
    }
    if (evidence.targetImageId && evidence.targetImageId !== target.Id) throw new Error("Verified image unexpectedly changed");
    return target;
  }

  async function currentCandidate(evidence, role, optional = false) {
    const atName = await docker.container(engine.services[role].name);
    if (!atName || atName.Id === evidence.old[role]) {
      if (optional) return null;
      throw new Error("Expected managed candidate is absent");
    }
    const candidate = assertRegistered(atName, role, engine, installationId, { networkIds: evidence.networkIds[role] });
    if (candidate.Config.Labels[JOB_LABEL] !== evidence.jobId || candidate.Image !== evidence.targetImageId
      || candidate.Config.Image !== evidence.target.image) throw new Error("Managed candidate identity did not match");
    return candidate;
  }

  async function beforeReplacement(evidence, ctx) {
    if (await gate() !== 0) throw new Error("Managed gateway is not drained");
    const old = await originals(evidence);
    if (!MUTABLE.every(role => stopped(old[role]))) throw new Error("A previous container is active");
    const { db } = await appSettings(ctx, old.app);
    const spec = migrationSpec(engine, installationId, evidence, db);
    const runner = assertMigration(await docker.container(runnerName(evidence.jobId)), runnerName(evidence.jobId),
      evidence.migration?.id, spec, evidence.targetImageId);
    const result = await migrationResult(docker, runner, evidence, ctx.postgres, db);
    if (!isDeepStrictEqual(result, evidence.migration.result)) throw new Error("Persisted migration result changed");
    return { old, result };
  }

  async function candidateReady(evidence, ctx, { cleanupMayRun = false } = {}) {
    if (await gate() !== 0) throw new Error("Managed gateway is not drained");
    const [app, cleanup] = await Promise.all(MUTABLE.map(role => currentCandidate(evidence, role)));
    if (!running(app) || (!cleanupMayRun && !stopped(cleanup))) throw new Error("Candidate startup is incomplete");
    const { env } = await appSettings(ctx, app);
    validateCleanup(cleanup);
    await waitApp(app);
    const version = (await docker.exec(app.Id, ["node", "-p", "require('/app/package.json').version"], {
      maxBytes: 128,
    })).toString("utf8").trim();
    if (version !== evidence.target.version) throw new Error("Candidate runtime version did not match");
    await withStore(env, probeGarage);
    if (await gate() !== 0) throw new Error("Managed gateway is not drained");
    return { app, cleanup };
  }

  async function safeToRollback(evidence, ctx) {
    if (!matchSelection(await selected(), evidence.previous)) return false;
    if (evidence.migration?.result?.appliedMigrations?.length || !IMAGE_ID.test(evidence.oldImageId)) return false;
    await gate();
    const old = await originals(evidence);
    if (stopped(old.app) && old.app.State.ExitCode === 137) return false;
    if ((await image(evidence.previous, true)).Id !== evidence.oldImageId) return false;
    const { db } = await appSettings(ctx, old.app);
    validateCleanup(old.cleanup);
    const ledger = await migrationLedger(docker, ctx.postgres, db);
    const runner = await docker.container(runnerName(evidence.jobId));
    if (!runner) return !evidence.migration && isDeepStrictEqual(ledger, evidence.ledger);
    const spec = migrationSpec(engine, installationId, evidence, db);
    assertMigration(runner, runnerName(evidence.jobId), evidence.migration?.id, spec, evidence.targetImageId);
    if (runner.State.Status === "created" && !evidence.migration?.startRequested) {
      return isDeepStrictEqual(ledger, evidence.ledger);
    }
    const result = await migrationResult(docker, runner, evidence, ctx.postgres, db);
    return result.appliedMigrations.length === 0;
  }

  async function preflight(job, release) {
    assertJob(job, release);
    const previous = await selected();
    if (previous.version !== job.previousVersion) throw new Error("Installed version does not match the update job");
    const ctx = await context();
    const old = { app: await service("app"), cleanup: await service("cleanup") };
    const previousImage = await image(previous, true);
    checkOldImage(old, previousImage.Id, previous.image);
    const { db, env } = await appSettings(ctx, old.app);
    validateCleanup(old.cleanup);
    if (!healthy(old.app) || !running(old.cleanup)) throw new Error("Managed application services are unhealthy");
    const migrations = orderedMigrations(release);
    const ledger = await migrationLedger(docker, ctx.postgres, db);
    await verifyUpgradePath(docker, old.app, ledger, migrations);
    await waitApp(old.app);
    await withStore(env, store => capacity(ctx, db, store, imageBudget(previousImage)));
    await save({
      format: 1, jobId: job.id, installationId, previous, oldImageId: previousImage.Id, ledger, migrations,
      target: { format: 1, installationId, version: release.version, image: release.image },
      old: Object.fromEntries(MUTABLE.map(role => [role, old[role].Id])),
      runtime: Object.fromEntries(MUTABLE.map(role => [role, replacementSpec(old[role], release.image, job.id)])),
      networkIds: Object.fromEntries(MUTABLE.map(role => [role, Object.fromEntries(
        Object.entries(old[role].NetworkSettings.Networks).map(([name, endpoint]) => [name, endpoint.NetworkID]),
      )])),
    });
  }

  async function pull(job, release) {
    const evidence = await record(job, release);
    const ctx = await context();
    const old = await oldAtRegisteredNames(evidence);
    await appSettings(ctx, old.app);
    await ensureImageSpace(imageBudget(await image(evidence.previous, true)));
    await assertStorage();
    await docker.pull(evidence.target.image, platform);
    await context();
    const target = await targetImage(evidence);
    await ensureImageSpace(PRIVATE_RESERVE);
    evidence.targetImageId = target.Id;
    await save(evidence);
  }

  async function quiesce(evidence) {
    await gate(true);
    const old = await oldAtRegisteredNames(evidence);
    await assertStorage();
    if (running(old.cleanup)) await docker.stop(old.cleanup.Id);
    await wait(async () => await gate() === 0, drainTimeout, "Managed gateway did not drain");
    const current = await oldAtRegisteredNames(evidence);
    await assertStorage();
    if (running(current.app)) await docker.stop(current.app.Id);
    await assertQuiescent(evidence);
  }

  async function drain(job) {
    const evidence = await record(job);
    const ctx = await context();
    const old = await oldAtRegisteredNames(evidence);
    await appSettings(ctx, old.app);
    await targetImage(evidence);
    await quiesce(evidence);
  }

  async function projectBackup(result) {
    await atomicWriteJson(join(config.paths.status, "backup-complete.json"), {
      installationId, jobId: result.id, completedAt: new Date().toISOString(),
    }, 0o644);
    return result;
  }

  async function backupRegistered(evidence, ctx) {
    const old = await assertQuiescent(evidence);
    const { db, env } = await appSettings(ctx, old.app);
    return withStore(env, async store => {
      const budget = await capacity(ctx, db, store);
      const result = await createVerifiedBackup({
        ...backupOptions(evidence), configuration: engine.backup.configuration, store,
        assertQuiescent: () => assertQuiescent(evidence),
        dump: path => dumpDatabase(docker, ctx.postgres, db, path, budget),
      });
      return projectBackup(result);
    });
  }

  async function backup(job) {
    return backupRegistered(await record(job), await context());
  }

  async function manualBackup(currentVersion, publishNotice) {
    const ctx = await context({ manual: true });
    const previous = await selected();
    if (previous.version !== currentVersion) throw new Error("Local backup selection disagrees with the journal");
    const oldImage = await image(previous, true);
    const old = { app: await service("app"), cleanup: await service("cleanup") };
    checkOldImage(old, oldImage.Id, previous.image);
    const { db, env } = await appSettings(ctx, old.app);
    validateCleanup(old.cleanup);

    let evidence;
    try { evidence = await readJson(manualPath, 4096); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
    if (evidence) {
      if (evidence.format !== 1 || evidence.installationId !== installationId || !isUuid(evidence.jobId)
        || !evidence.previous || !matchSelection(evidence.previous, previous)
        || evidence.oldImageId !== oldImage.Id || MUTABLE.some(role => evidence.old?.[role] !== old[role].Id)) {
        throw new Error("Interrupted local backup identity did not match");
      }
    } else {
      if (!healthy(old.app) || !running(old.cleanup)) throw new Error("Managed application services are unhealthy");
      await withStore(env, store => capacity(ctx, db, store));
      evidence = {
        format: 1, installationId, previous, jobId: randomUUID(), oldImageId: oldImage.Id,
        old: Object.fromEntries(MUTABLE.map(role => [role, old[role].Id])),
      };
      await atomicWriteJson(manualPath, evidence);
    }

    await publishNotice(true);
    try {
      await quiesce(evidence);
      try { return await projectBackup(await verifyBackup(engine.backup.root, backupOptions(evidence))); }
      catch (error) { if (error.code !== "ENOENT") throw error; }
      return await backupRegistered(evidence, ctx);
    } finally {
      const pending = await gate();
      await assertStorage();
      const original = await oldAtRegisteredNames(evidence);
      if (!running(original.app)) {
        if (!stopped(original.app) || original.app.State.ExitCode === 137 || pending !== 0) {
          throw new Error("Local backup cannot safely restart the app");
        }
        await docker.start(original.app.Id);
      }
      await waitApp(original.app);
      if (!running(original.cleanup)) await docker.start(original.cleanup.Id);
      const active = await service("cleanup");
      if (active.Id !== original.cleanup.Id || !running(active)) throw new Error("Local backup could not resume cleanup");
      await unlink(manualPath);
      await syncDirectory(config.paths.journal);
      await publishNotice(false);
    }
  }

  async function migrate(job, release) {
    const evidence = await record(job, release);
    const ctx = await context();
    const old = await assertQuiescent(evidence);
    const { db } = await appSettings(ctx, old.app);
    await verifyBackup(engine.backup.root, backupOptions(evidence), job.backup);
    await assertQuiescent(evidence);
    const target = await targetImage(evidence);
    if (await databaseFreeBytes(docker, ctx.postgres) < await databaseSize(docker, ctx.postgres, db) + PRIVATE_RESERVE) {
      throw new Error("Insufficient database filesystem space for migration");
    }
    if (target.Id !== evidence.targetImageId || !isDeepStrictEqual(await migrationLedger(docker, ctx.postgres, db), evidence.ledger)) {
      throw new Error("Current schema state changed before migration");
    }
    const name = runnerName(job.id);
    const spec = migrationSpec(engine, installationId, evidence, db);
    if (evidence.migration || await docker.container(name)) throw new Error("Migration slot is not empty");
    await assertStorage();
    const { Id } = await docker.create(name, spec, platform);
    if (!CONTAINER_ID.test(Id)) throw new Error("Invalid target migration identity");
    assertMigration(await docker.container(Id), name, Id, spec, target.Id);
    evidence.migration = { id: Id, startRequested: false };
    await save(evidence);
    await assertQuiescent(evidence);
    evidence.migration.startRequested = true;
    await save(evidence);
    await docker.start(Id);
    await waitForMigration(docker, Id);
    const runner = assertMigration(await docker.container(Id), name, Id, spec, target.Id);
    const result = await migrationResult(docker, runner, evidence, ctx.postgres, db);
    evidence.migration.result = result;
    await save(evidence);
    return result;
  }

  async function startCandidate(job, release) {
    const evidence = await record(job, release);
    const ctx = await context();
    await targetImage(evidence);
    const { old } = await beforeReplacement(evidence, ctx);
    for (const role of MUTABLE) {
      await assertStorage();
      const name = engine.services[role].name;
      const atName = await docker.container(name);
      let candidate;
      if (atName?.Id === old[role].Id) {
        if (await docker.container(heldName(role, job.id))) throw new Error("Reserved rollback container name is occupied");
        await docker.rename(old[role].Id, heldName(role, job.id));
      } else if (atName) candidate = await currentCandidate(evidence, role);
      if (!candidate) {
        const result = await docker.create(name, evidence.runtime[role], platform);
        candidate = await currentCandidate(evidence, role);
        if (result.Id !== candidate.Id) throw new Error("Created candidate identity did not match");
      }
      if (role === "app" && !running(candidate)) await docker.start(candidate.Id);
      if (role === "cleanup" && !stopped(candidate)) throw new Error("Cleanup started before commit");
    }
  }

  async function verify(job, release) {
    const evidence = await record(job, release);
    const ctx = await context();
    await beforeReplacement(evidence, ctx);
    await candidateReady(evidence, ctx);
  }

  async function commit(job, release) {
    const evidence = await record(job, release);
    const ctx = await context();
    const current = await selected();
    if (!matchSelection(current, evidence.previous) && !matchSelection(current, evidence.target)) {
      throw new Error("Image selection changed concurrently");
    }
    await beforeReplacement(evidence, ctx);
    await candidateReady(evidence, ctx);
    await assertStorage();
    if (!matchSelection(current, evidence.target)) await atomicWriteJson(selectionPath, evidence.target);
  }

  async function rollback(job) {
    const evidence = await record(job);
    const ctx = await context();
    if (!await safeToRollback(evidence, ctx)) throw new Error("Previous application cannot be safely restored");
    const old = await originals(evidence);
    for (const role of MUTABLE) {
      await assertStorage();
      const candidate = await currentCandidate(evidence, role, true);
      if (candidate) {
        if (running(candidate)) {
          if (await gate() !== 0) throw new Error("Candidate app operations did not drain");
          await docker.stop(candidate.Id);
        }
        const inspected = await currentCandidate(evidence, role);
        if (!stopped(inspected)) throw new Error("Candidate is not stopped");
        await docker.remove(inspected.Id);
      }
      const name = engine.services[role].name;
      if (old[role].Name !== "/" + name) await docker.rename(old[role].Id, name);
    }
  }

  async function removeStopped(container) {
    if (!stopped(container)) throw new Error("Old container cannot be removed while active");
    await docker.remove(container.Id);
  }

  async function resume(job) {
    const evidence = await record(job);
    const ctx = await context();
    const current = await selected();
    await gate();
    const pair = job.rolledBack ? await oldAtRegisteredNames(evidence)
      : Object.fromEntries(await Promise.all(MUTABLE.map(async role => [role, await currentCandidate(evidence, role)])));
    if (!matchSelection(current, job.rolledBack ? evidence.previous : evidence.target)) {
      throw new Error("Managed image selection has not been committed");
    }
    const { db } = await appSettings(ctx, pair.app);
    validateCleanup(pair.cleanup);
    if (job.rolledBack) {
      if (!await safeToRollback(evidence, ctx)) throw new Error("Previous application cannot be safely restored");
      await assertStorage();
      if (!running(pair.app)) await docker.start(pair.app.Id);
      await waitApp(pair.app);
    } else await candidateReady(evidence, ctx, { cleanupMayRun: true });
    await assertStorage();
    if (!running(pair.cleanup)) await docker.start(pair.cleanup.Id);
    const active = await service("cleanup");
    if (active.Id !== pair.cleanup.Id || !running(active)) throw new Error("Managed cleanup did not restart");

    // The controller still publishes maintenance here. Each retirement uses the
    // exact retained ID and is idempotent across worker and daemon restarts.
    if (!job.rolledBack) {
      for (const role of MUTABLE) {
        const old = await docker.container(evidence.old[role]);
        if (old) {
          assertRegistered(old, role, engine, installationId, { name: heldName(role, job.id) });
          if (old.Id !== evidence.old[role] || old.Image !== evidence.oldImageId) throw new Error("Retired application did not match");
          await removeStopped(old);
        }
      }
    }
    const runner = await docker.container(runnerName(job.id));
    if (runner) {
      assertMigration(runner, runnerName(job.id), evidence.migration?.id,
        migrationSpec(engine, installationId, evidence, db), evidence.targetImageId);
      // Keep a zero-migration proof until the controller has made resume durable.
      if (!job.rolledBack) await removeStopped(runner);
    }
  }

  async function reconcile(job, release) {
    assertJob(job, release);
    const step = job.inFlight;
    const completed = result => ({ action: "completed", step, result });
    const keep = { action: "continue" };
    const unsafe = { action: "recovery" };
    if (job.phase === "preflight" && step === null) return keep;
    if (!job.maintenance && ["preflight", "pull"].includes(step) && job.phase === step) {
      try {
        const current = await selected();
        const ctx = await context();
        const old = { app: await service("app"), cleanup: await service("cleanup") };
        if (current.version !== job.previousVersion || !healthy(old.app) || !running(old.cleanup)) return unsafe;
        checkOldImage(old, (await image(current, true)).Id, current.image);
        await appSettings(ctx, old.app);
        validateCleanup(old.cleanup);
        if (step === "pull") {
          const evidence = await record(job, release);
          if (!matchSelection(current, evidence.previous) || MUTABLE.some(role => old[role].Id !== evidence.old[role])) {
            return unsafe;
          }
          if (evidence.targetImageId) {
            try {
              const target = await targetImage(evidence);
              if (target.Id === evidence.targetImageId) return completed();
            } catch { /* The installed pair is still healthy. An unverified pull can be abandoned. */ }
          }
        }
        return { action: "abort-online", step };
      } catch {
        return unsafe;
      }
    }

    const evidence = await record(job);
    const ctx = await context();
    if (step === null) {
      if (job.phase === "backup" || job.phase === "migrate") await assertQuiescent(evidence);
      else if (["pull", "warning", "drain"].includes(job.phase)) await oldAtRegisteredNames(evidence);
      else if (["startCandidate", "verify", "commit"].includes(job.phase)) await beforeReplacement(evidence, ctx);
      return keep;
    }
    if (step === "resume") {
      await resume(job);
      return completed();
    }
    if (step === "rollback") {
      await rollback(job);
      return completed();
    }

    try {
      if (step === "drain") {
        await assertQuiescent(evidence);
        return completed();
      }
      if (step === "backup") {
        await assertQuiescent(evidence);
        return completed(await projectBackup(await verifyBackup(engine.backup.root, backupOptions(evidence))));
      }
      if (step === "migrate") {
        const old = await assertQuiescent(evidence);
        const { db } = await appSettings(ctx, old.app);
        const spec = migrationSpec(engine, installationId, evidence, db);
        const runner = assertMigration(await docker.container(runnerName(job.id)), runnerName(job.id),
          evidence.migration?.id, spec, evidence.targetImageId);
        const result = await migrationResult(docker, runner, evidence, ctx.postgres, db);
        evidence.migration.result = result;
        await save(evidence);
        return completed(result);
      }
      if (step === "startCandidate") {
        await beforeReplacement(evidence, ctx);
        const [app, cleanup] = await Promise.all(MUTABLE.map(role => currentCandidate(evidence, role)));
        if (running(app) && stopped(cleanup)) return completed();
      }
      if (step === "verify") {
        await verify(job);
        return completed();
      }
      if (step === "commit") {
        await commit(job);
        return completed();
      }
      if (step === "pull") {
        const pinned = await targetImage(evidence);
        if (pinned.Id === evidence.targetImageId) return completed();
      }
    } catch { /* Only affirmative independent rollback proof can leave maintenance. */ }
    if (!job.maintenance) return unsafe;
    try { return await safeToRollback(evidence, ctx) ? { action: "rollback" } : unsafe; }
    catch { return unsafe; }
  }

  return { preflight, pull, drain, backup, migrate, startCandidate, verify, commit, resume, rollback, reconcile, manualBackup };
}
