import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import test from "node:test";
import { DockerClient } from "../updater/docker.mjs";
import { containerFingerprint, replacementSpec } from "../updater/engine-registration.mjs";
import { fetchCatalog } from "../updater/main.mjs";

const digest = "b".repeat(64);
const image = "ghcr.io/jnanasagara/enderchest@sha256:" + digest;

async function httpEngine(t, handle) {
  const server = createServer(handle);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return new DockerClient({ host: "127.0.0.1", port: server.address().port, timeout: 1000 });
}

test("Docker pull sends the exact immutable digest and aborts on progress errors", async t => {
  let seen;
  const docker = await httpEngine(t, (request, response) => {
    seen = new URL(request.url, "http://fixture");
    response.end('{"status":"working"}\n{"errorDetail":{"message":"private registry failure"}}\n');
  });
  await assert.rejects(docker.pull(image, "linux/amd64"), /pull failed/i);
  assert.equal(seen.pathname, "/v1.48/images/create");
  assert.equal(seen.searchParams.get("fromImage"), "ghcr.io/jnanasagara/enderchest");
  assert.equal(seen.searchParams.get("tag"), "sha256:" + digest);
  assert.equal(seen.searchParams.get("platform"), "linux/amd64");
  await assert.rejects(docker.pull("ghcr.io/jnanasagara/enderchest:latest", "linux/amd64"), /digest/i);
});

function runtime() {
  const Id = "a".repeat(64);
  return {
    Id, Name: "/fixture-app", Image: "sha256:" + digest,
    Config: {
      Hostname: Id.slice(0, 12), Image: image, Env: ["PUBLIC_APP_URL=https://ender.example", "POSTGRES_PASSWORD=fixture"],
      Cmd: ["npm", "start"], Entrypoint: ["docker-entrypoint.sh"], Labels: { "com.docker.compose.project": "fixture" },
    },
    HostConfig: { Memory: 1234567, NanoCpus: 750000000, Binds: ["/source:/status:ro"], RestartPolicy: { Name: "unless-stopped" } },
    Mounts: [{ Type: "bind", Source: "/source", Destination: "/status", RW: false, Propagation: "rprivate" }],
    NetworkSettings: { Networks: { fixture: {
      NetworkID: "c".repeat(64), IPAddress: "172.19.0.2", Aliases: ["fixture-app", "app"], IPAMConfig: null,
    } } },
  };
}

test("app replacement retains registered network aliases, limits, private settings and bind configuration", () => {
  const old = runtime();
  const spec = replacementSpec(old, image);
  assert.equal(spec.Image, image);
  assert.equal(spec.Hostname, undefined);
  assert.deepEqual(spec.Env, old.Config.Env);
  assert.deepEqual(spec.Labels, old.Config.Labels);
  assert.equal(spec.HostConfig.Memory, 1234567);
  assert.deepEqual(spec.HostConfig.Binds, ["/source:/status:ro"]);
  assert.deepEqual(spec.NetworkingConfig.EndpointsConfig.fixture.Aliases, ["fixture-app", "app"]);
  assert.equal(spec.NetworkingConfig.EndpointsConfig.fixture.IPAddress, undefined);
  const changed = runtime();
  changed.NetworkSettings.Networks.fixture.IPAddress = "172.19.0.9";
  changed.Id = "d".repeat(64);
  changed.Config.Hostname = changed.Id.slice(0, 12);
  assert.equal(containerFingerprint(changed), containerFingerprint(old));
  changed.HostConfig.Memory = 999;
  assert.notEqual(containerFingerprint(changed), containerFingerprint(old));
});

test("catalog HTTPS downloads reject redirects and oversized source responses before using the data", async () => {
  const source = { catalogUrl: "https://catalog.example/feed", signatureUrl: "https://catalog.example/sig" };
  const seen = [];
  await assert.rejects(fetchCatalog(source, { fetcher: async (url, options) => {
    seen.push({ url, redirect: options.redirect });
    return new Response(null, { status: 302, headers: { location: "https://elsewhere.example" } });
  } }));
  assert.ok(seen.length > 0);
  assert.ok(seen.every(call => call.redirect === "error" && call.url.startsWith("https://catalog.example")));
  await assert.rejects(fetchCatalog(source, { fetcher: async url => url.endsWith("feed")
    ? new Response(new Uint8Array(1024 * 1024 + 1))
    : new Response("{}") }), /size/i);
});

test("target migration inventory hashes every image-local SQL file and rejects a catalog mismatch before connecting", async () => {
  const { migrationInventory, applyMigrations } = await import("../scripts/apply-migrations.mjs");
  const inventory = await migrationInventory();
  assert.equal(inventory[0].name, "001_initial_schema.sql");
  const { readdir } = await import("node:fs/promises");
  const names = (await readdir(new URL("../migrations/", import.meta.url))).filter(name => name.endsWith(".sql")).sort();
  assert.deepEqual(inventory.map(({ name }) => name), names);
  assert.match(inventory[0].sha256, /^[a-f0-9]{64}$/);
  const manifest = structuredClone(inventory);
  manifest[0].sha256 = "0".repeat(64);
  await assert.rejects(applyMigrations({ inventory: manifest, version: "0.1.5", env: {} }), /inventory/i);
});

test("worker rejects other daemon identity, wrong installed service and unverified local digest before Docker mutations", async t => {
  const { engineFixture } = await import("./fixtures/updater-test-engine.mjs");
  const { adapter, controls, calls, services, release, job } = await engineFixture(t);
  const engine = adapter();
  const savedDaemon = controls.daemon;
  controls.daemon = "unrelated-daemon";
  await assert.rejects(engine.preflight(job, release), /identity/);
  controls.daemon = savedDaemon;
  services.get("app").Config.Labels["io.enderchest.installation"] = "foreign";
  await assert.rejects(engine.preflight(job, release), /registered/i);
  assert.equal(calls.filter(({method}) => method === "POST" || method === "DELETE").length, 0);
  services.get("app").Config.Labels["io.enderchest.installation"] = "8e7ae1bf-0690-4873-acf7-964739ccdb7e";
  await engine.preflight(job, release);
  controls.targetPin = false;
  await assert.rejects(engine.pull(job, release), /digest/i);
  assert.ok(calls.some(({ path }) => path === "/images/create"));
  assert.ok(!calls.some(({ path }) => path.endsWith("/stop")));
});

test("worker retains app settings, keeps maintenance through resume, and reconciles durable selection after interruption", async t => {
  const { readFile } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const { engineFixture } = await import("./fixtures/updater-test-engine.mjs");
  const { adapter, controls, calls, services, release, job, root, look, target } = await engineFixture(t);
  let engine = adapter();
  await engine.preflight(job, release);
  await engine.pull(job, release);
  controls.maintenance = true;
  controls.activeRequests = 1;
  await engine.drain(job);
  const stopCalls = calls.filter(({ path }) => path.endsWith("/stop"));
  assert.deepEqual(stopCalls.map(({ path }) => path), ["cleanup", "app"].map(role =>
    "/containers/" + services.get(role).Id + "/stop"));
  const evidence = await engine.backup(job);
  job.backup = evidence;
  await assert.rejects(engine.migrate({ ...job, backup: { ...evidence, sha256: "2".repeat(64) } }, release), /hash/i);
  const migrated = await engine.migrate(job, release);
  assert.deepEqual(migrated, { appliedMigrations: ["002_fixture.sql"] });
  engine = adapter();
  assert.deepEqual(await engine.reconcile({ ...job, phase: "migrate", inFlight: "migrate", maintenance: true }),
    { action: "completed", step: "migrate", result: migrated });
  await engine.startCandidate(job, release);
  await engine.verify(job, release);
  await engine.commit(job, release);
  const selection = JSON.parse(await readFile(join(root.selection, "selection.json"), "utf8"));
  assert.equal(selection.image, target);
  assert.equal(selection.version, release.version);
  engine = adapter();
  assert.equal((await engine.reconcile({ ...job, phase: "commit", inFlight: "commit", maintenance: true })).action, "completed");
  await engine.resume(job);
  assert.equal(controls.maintenance, true);
  assert.equal(look("fixture-app").HostConfig.Memory, 100_000_000);
  assert.ok(look("fixture-app").Config.Env.includes("PUBLIC_APP_URL=https://fixture.example"));
  assert.deepEqual(look("fixture-app").Mounts, services.get("app").Mounts);
  assert.deepEqual(look("fixture-app").NetworkSettings.Networks.fixture_default.Aliases, ["fixture-app", "app"]);
  assert.ok(look("fixture-cleanup").State.Running);
  const runner = calls.find(({ path, input }) => path === "/containers/create" && input.Cmd[0] === "apply");
  assert.equal(runner.input.Image, target);
  assert.ok(!runner.input.Env.some(entry => entry.includes("S3_") || entry.includes("MAINTENANCE_TOKEN")));
  assert.equal(runner.input.HostConfig.Binds, undefined);
});

test("attempted migration failure holds maintenance and cannot restore the old app", async t => {
  const { engineFixture } = await import("./fixtures/updater-test-engine.mjs");
  const { adapter, controls, release, job, look } = await engineFixture(t, { failMigration: true });
  const engine = adapter();
  await engine.preflight(job, release);
  await engine.pull(job, release);
  controls.maintenance = true;
  await engine.drain(job);
  job.backup = await engine.backup(job);
  await assert.rejects(engine.migrate(job, release), /did not complete/);
  const proof = await adapter().reconcile({ ...job, phase: "migrate", inFlight: "migrate", maintenance: true });
  assert.equal(proof.action, "recovery");
  assert.equal(controls.migrationStart, 1);
  assert.equal(look("fixture-app").State.Running, false);
});

test("verified zero-migration rollback restores the exact prior image without opening the public gate", async t => {
  const { engineFixture } = await import("./fixtures/updater-test-engine.mjs");
  const original = { name: "001_fixture.sql", sha256: "c".repeat(64) };
  const { adapter, controls, release, job, look, services, previous } = await engineFixture(t, { migrations: [original] });
  const engine = adapter();
  await engine.preflight(job, release);
  await engine.pull(job, release);
  controls.maintenance = true;
  await engine.drain(job);
  job.backup = await engine.backup(job);
  assert.deepEqual(await engine.migrate(job, release), { appliedMigrations: [] });
  await engine.startCandidate(job, release);
  controls.appHealthy = false;
  assert.equal((await adapter().reconcile({ ...job, phase: "verify", inFlight: "verify", maintenance: true })).action, "rollback");
  await engine.rollback(job);
  await engine.resume({ ...job, rolledBack: true });
  assert.equal(controls.maintenance, true);
  assert.equal(look("fixture-app").Config.Image, previous);
  assert.equal(look("fixture-app").Id, services.get("app").Id);
  assert.ok(look("fixture-cleanup").State.Running);
});

test("uncertain gateway cannot stop the app or produce a consistent backup", async t => {
  const { engineFixture } = await import("./fixtures/updater-test-engine.mjs");
  const { adapter, controls, release, job, look } = await engineFixture(t);
  const engine = adapter();
  await engine.preflight(job, release);
  await engine.pull(job, release);
  controls.maintenance = true;
  controls.uncertain = true;
  await assert.rejects(engine.drain(job), /uncertain/);
  await assert.rejects(engine.backup(job), /maintenance|uncertain/);
  assert.equal(look("fixture-app").State.Running, true);
});

test("missing durable image selection fails closed even after a completed update", async t => {
  const { unlink } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const { engineFixture } = await import("./fixtures/updater-test-engine.mjs");
  const { adapter, controls, release, job, root } = await engineFixture(t);
  const engine = adapter();
  await engine.preflight(job, release);
  await engine.pull(job, release);
  controls.maintenance = true;
  await engine.drain(job);
  job.backup = await engine.backup(job);
  await engine.migrate(job, release);
  await engine.startCandidate(job, release);
  await engine.commit(job, release);
  await engine.resume(job);
  await unlink(join(root.selection, "selection.json"));
  await assert.rejects(adapter().preflight(job, release), /selection/i);
});

test("cleanup uses its locally configured gateway and never follows a redirect with the cleanup credential", async t => {
  const { spawn } = await import("node:child_process");
  const observed = [];
  let destinationHits = 0;
  let originalRequest;
  const contacted = new Promise(resolve => { originalRequest = resolve; });
  const destination = createServer((_request, response) => {
    destinationHits++;
    response.end();
  });
  destination.listen(0, "127.0.0.1");
  await once(destination, "listening");
  t.after(() => new Promise(resolve => { destination.close(resolve); destination.closeAllConnections(); }));
  const gateway = createServer((request, response) => {
    observed.push({ url: request.url, method: request.method, authorization: request.headers.authorization });
    response.writeHead(307, { Location: "http://127.0.0.1:" + destination.address().port + "/redirected" }).end();
    originalRequest();
  });
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  t.after(() => new Promise(resolve => { gateway.close(resolve); gateway.closeAllConnections(); }));
  const origin = "http://127.0.0.1:" + gateway.address().port;
  const child = spawn(process.execPath, ["scripts/cleanup.mjs"], {
    env: { ...process.env, ENDER_CLEANUP_ORIGIN: origin, MAINTENANCE_TOKEN: "f".repeat(64) },
    stdio: ["ignore", "ignore", "pipe"],
  });
  const closed = once(child, "exit");
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM"); await closed; });
  const failed = once(child.stderr, "data");
  await Promise.race([contacted, new Promise((_, reject) => {
    const timer = setTimeout(() => reject(new Error("Cleanup did not reach its configured gateway")), 3000);
    timer.unref();
  })]);
  await failed;
  assert.deepEqual(observed, [{ url: "/api/maintenance/cleanup", method: "POST", authorization: "Bearer " + "f".repeat(64) }]);
  assert.equal(destinationHits, 0);

  const invalid = spawn(process.execPath, ["scripts/cleanup.mjs"], {
    env: { ...process.env, ENDER_CLEANUP_ORIGIN: origin + "/unexpected", MAINTENANCE_TOKEN: "g".repeat(64) },
    stdio: "ignore",
  });
  assert.deepEqual(await once(invalid, "exit"), [1, null]);
});

test("worker heartbeat advances independently of a blocked catalog tick and stops on shutdown", async t => {
  const { generateKeyPairSync, randomUUID } = await import("node:crypto");
  const { mkdtemp, readFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { setTimeout: pause } = await import("node:timers/promises");
  const { runWorker } = await import("../updater/main.mjs");
  const root = await mkdtemp(join(tmpdir(), "ender-heartbeat-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const close = new AbortController();
  const { publicKey } = generateKeyPairSync("ed25519");
  const installationId = randomUUID();
  const paths = Object.fromEntries(["requests", "journal", "status"].map(key => [key, join(root, key)]));
  const config = {
    format: 1, installationId, currentVersion: "0.1.5", platform: "linux/amd64", updaterVersion: "1.0.0",
    paths, backupDirectory: "private fixture", trustedKeys: { fixture: publicKey.export({ type: "spki", format: "pem" }) },
    source: { catalogUrl: "https://fixture.example/catalog", signatureUrl: "https://fixture.example/signature" },
  };
  const steps = ["preflight", "pull", "drain", "backup", "migrate", "startCandidate",
    "verify", "commit", "resume", "rollback", "reconcile"];
  let startFetch;
  const fetchStarted = new Promise(resolve => { startFetch = resolve; });
  const running = runWorker(config, {
    signal: close.signal, heartbeatMs: 10, engine: Object.fromEntries(steps.map(step => [step, async () => {}])),
    fetcher: async (_url, { signal }) => {
      startFetch();
      await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    },
  });
  t.after(async () => { close.abort(); await running; });
  await fetchStarted;
  const reportPath = join(paths.status, "worker-health.json");
  const first = JSON.parse(await readFile(reportPath));
  let next = first;
  for (let attempt = 0; next.seenAt === first.seenAt && attempt < 30; attempt++) {
    await pause(10);
    next = JSON.parse(await readFile(reportPath));
  }
  assert.equal(next.installationId, installationId);
  assert.deepEqual(Object.keys(next).sort(), ["installationId", "seenAt"]);
  assert.notEqual(next.seenAt, first.seenAt);
  close.abort();
  await running;
  const stopped = await readFile(reportPath, "utf8");
  await pause(30);
  assert.equal(await readFile(reportPath, "utf8"), stopped);
});

test("local manual backup reuses quiescence and preserves app and cleanup without changing selection", async t => {
  const { readFile } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const { engineFixture } = await import("./fixtures/updater-test-engine.mjs");
  const { adapter, controls, root, services, activateManual, previous } = await engineFixture(t);
  const worker = activateManual();
  const engine = adapter(worker.Config.Hostname);
  const backup = await engine.manualBackup("0.1.5", async enabled => {
    controls.maintenance = enabled;
    if (enabled) controls.activeRequests = 1;
  });
  assert.equal(backup.verified, true);
  assert.equal(controls.maintenance, false);
  assert.equal(services.get("app").State.Running, true);
  assert.equal(services.get("cleanup").State.Running, true);
  assert.equal(JSON.parse(await readFile(join(root.selection, "selection.json"))).image, previous);
  await assert.rejects(readFile(join(root.journal, "manual-backup.json")), { code: "ENOENT" });
});

test("worker refuses a conflicting backend DNS alias without sending a credential or Docker mutation", async t => {
  const { engineFixture } = await import("./fixtures/updater-test-engine.mjs");
  const { adapter, controls, calls, release, job } = await engineFixture(t);
  controls.foreignAlias = true;
  await assert.rejects(adapter().preflight(job, release), /alias/i);
  assert.ok(!calls.some(({ method }) => method === "POST" || method === "DELETE"));
});

test("worker checks the PostgreSQL data filesystem before pulling a target or entering maintenance", async t => {
  const { engineFixture } = await import("./fixtures/updater-test-engine.mjs");
  const { adapter, controls, calls, release, job } = await engineFixture(t);
  controls.freeDatabaseKiB = "1024";
  await assert.rejects(adapter().preflight(job, release), /space/i);
  assert.ok(!calls.some(({ path }) => path === "/images/create" || path.endsWith("/stop")));
});

test("interrupted manual backup keeps the controller closed until the same local coordinator resumes the installed pair", async t => {
  const { generateKeyPairSync } = await import("node:crypto");
  const { readFile } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const { createController } = await import("../updater/controller.mjs");
  const { runManualBackup } = await import("../updater/main.mjs");
  const { engineFixture } = await import("./fixtures/updater-test-engine.mjs");
  const { adapter, activateManual, config, controls, root } = await engineFixture(t);
  const { publicKey } = generateKeyPairSync("ed25519");
  Object.assign(config, {
    format: 1, updaterVersion: "1.0.0", backupDirectory: "test",
    trustedKeys: { fixture: publicKey.export({ type: "spki", format: "pem" }) },
    source: { catalogUrl: "https://fixture.example/catalog", signatureUrl: "https://fixture.example/signature" },
  });
  const dependencies = { engine: adapter(), fetchCatalog: async () => { throw new Error("No catalog in fixture"); } };
  const controller = await createController(config, dependencies);
  const noticePath = join(root.status, "public-notice.json");
  try {
    await assert.rejects(runManualBackup(config, { engine: adapter() }), /lock/i);
  } finally {
    await controller.close();
  }

  const worker = activateManual();
  controls.maintenance = true;
  controls.uncertain = true;
  await assert.rejects(runManualBackup(config, { engine: adapter(worker.Config.Hostname) }), /uncertain/i);
  const marker = JSON.parse(await readFile(join(root.journal, "manual-backup.json")));
  assert.equal(marker.installationId, config.installationId);
  assert.equal(JSON.parse(await readFile(noticePath)).maintenance, true);
  await assert.rejects(createController(config, dependencies), /interrupted local backup/i);
  assert.equal(JSON.parse(await readFile(noticePath)).maintenance, true);

  controls.uncertain = false;
  const backup = await runManualBackup(config, { engine: adapter(worker.Config.Hostname) });
  assert.equal(backup.id, marker.jobId);
  assert.equal(JSON.parse(await readFile(noticePath)).maintenance, false);
  const restarted = await createController(config, dependencies);
  await restarted.close();
});

test("a removed or substituted object-disk marker blocks pull and all subsequent Docker mutations", async t => {
  const { readFile, unlink, writeFile, symlink } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const { engineFixture } = await import("./fixtures/updater-test-engine.mjs");
  const fx = await engineFixture(t);
  const { adapter, calls, controls, root, release, job } = fx;
  const marker = join(root.objects, ".enderchest-storage-id");
  const expected = "c".repeat(32);
  await writeFile(marker, expected + "\n");
  const engine = adapter();
  await engine.preflight(job, release);
  await writeFile(marker, "d".repeat(32));
  await assert.rejects(engine.pull(job, release), /storage identity/i);
  assert.equal(await readFile(marker, "utf8"), "d".repeat(32));
  await unlink(marker);
  await assert.rejects(engine.pull(job, release), /storage identity/i);
  await assert.rejects(readFile(marker), { code: "ENOENT" });
  const outside = join(root.private, "wrong-marker");
  await writeFile(outside, expected);
  await symlink(outside, marker);
  await assert.rejects(engine.pull(job, release), /storage identity/i);
  await unlink(marker);
  await writeFile(marker, expected + "\r\n");
  await engine.pull(job, release);
  controls.maintenance = true;
  await writeFile(marker, "d".repeat(32));
  await assert.rejects(engine.drain(job), /storage identity/i);
  assert.equal(calls.filter(({ path }) => path === "/images/create").length, 1);
  assert.ok(!calls.some(({ path }) => /\/(stop|wait)$/.test(path) || path === "/containers/create"));
});

test("a registered anonymous volume cannot allocate fresh candidate storage", async t => {
  const { containerFingerprint } = await import("../updater/engine-registration.mjs");
  const { engineFixture } = await import("./fixtures/updater-test-engine.mjs");
  const { adapter, calls, config, services, release, job } = await engineFixture(t);
  const app = services.get("app");
  app.Config.Volumes = { "/cache": {} };
  app.Mounts.push({ Type: "volume", Name: "ab".repeat(32), Source: "/daemon/old-cache", Destination: "/cache", RW: true });
  config.engine.services.app.fingerprint = containerFingerprint(app);
  await assert.rejects(adapter().preflight(job, release), /mount|volume/i);
  assert.ok(!calls.some(({ method }) => method === "POST" || method === "DELETE"));
});

test("a registered app or gateway may not mount the Docker socket directly or through parent directories", async t => {
  const { containerFingerprint } = await import("../updater/engine-registration.mjs");
  const { engineFixture } = await import("./fixtures/updater-test-engine.mjs");
  const { adapter, calls, config, services, release, job } = await engineFixture(t);
  for (const [role, source] of [["app", "/var/run/docker.sock"], ["gateway", "/var/run"], ["gateway", "/var"]]) {
    const service = services.get(role);
    const oldMounts = service.Mounts;
    const oldInput = service.HostConfig.Mounts;
    service.Mounts = [...oldMounts, { Type: "bind", Source: source, Destination: "/custom", RW: false }];
    service.HostConfig.Mounts = [...(oldInput ?? []), { Type: "bind", Source: source, Target: "/custom", ReadOnly: true }];
    config.engine.services[role].fingerprint = containerFingerprint(service);
    await assert.rejects(adapter().preflight(job, release), /mount|socket/i);
    service.Mounts = oldMounts;
    service.HostConfig.Mounts = oldInput;
    config.engine.services[role].fingerprint = containerFingerprint(service);
  }
  assert.ok(!calls.some(({ method }) => method === "POST" || method === "DELETE"));
});

test("unstarted or interrupted online effects can be abandoned while the app and cleanup remain registered and running", async t => {
  const { engineFixture } = await import("./fixtures/updater-test-engine.mjs");
  const { adapter, calls, services, release, job } = await engineFixture(t);
  let failed = await adapter().reconcile({ ...job, phase: "preflight", inFlight: "preflight", maintenance: false }, release);
  assert.deepEqual(failed, { action: "abort-online", step: "preflight" });
  await adapter().preflight(job, release);
  failed = await adapter().reconcile({ ...job, phase: "preflight", inFlight: "preflight", maintenance: false }, release);
  assert.deepEqual(failed, { action: "abort-online", step: "preflight" });
  failed = await adapter().reconcile({ ...job, phase: "pull", inFlight: "pull", maintenance: false }, release);
  assert.deepEqual(failed, { action: "abort-online", step: "pull" });
  await adapter().pull(job, release);
  assert.deepEqual(await adapter().reconcile({ ...job, phase: "pull", inFlight: "pull", maintenance: false }, release),
    { action: "completed", step: "pull", result: undefined });
  services.get("app").State.Running = false;
  assert.deepEqual(await adapter().reconcile({ ...job, phase: "preflight", inFlight: "preflight", maintenance: false }, release),
    { action: "recovery" });
  assert.ok(!calls.some(({ path }) => /\/stop$/.test(path)));
});

test("image capacity is measured on every registered daemon filesystem, including a separate content store", async t => {
  const { containerFingerprint } = await import("../updater/engine-registration.mjs");
  const { engineFixture } = await import("./fixtures/updater-test-engine.mjs");
  const { statfs } = await import("node:fs/promises");
  const { adapter, config, controls, calls, services, release, job } = await engineFixture(t);
  const contentPath = "/dev";
  const root = await statfs("/", { bigint: true });
  const small = await statfs(contentPath + "/shm", { bigint: true }).catch(error => {
    if (["ENOENT", "ENOSYS", "ENOTDIR"].includes(error.code)) return null;
    throw error;
  });
  if (!small) {
    t.skip("Requires the Linux shared-memory fixture filesystem");
    return;
  }
  const rootBytes = root.bavail * root.bsize;
  const contentBytes = small.bavail * small.bsize;
  if (rootBytes <= contentBytes + 128n * 1024n ** 2n) {
    t.skip("Requires a fixture filesystem with materially less free space than the test runner root");
    return;
  }
  // The old app's test image yields a pull estimate between these distinct
  // capacities without depending on the host's tmpfs size.
  controls.previousImageSize = Number((rootBytes + contentBytes) / 4n);
  const contentSource = "/daemon/containerd";
  config.engine.imageStore = {
    backend: "containerd", dockerRootDir: "/daemon/docker", attestation: "external-config",
    filesystems: [
      ...config.engine.imageStore.filesystems,
      { source: contentSource, target: contentPath, directories: ["shm"] },
    ],
  };
  controls.driver = "overlayfs";
  controls.containerd = true;
  const worker = services.get("worker");
  worker.Mounts.push({ Type: "bind", Source: contentSource, Destination: contentPath, RW: false });
  worker.HostConfig.Mounts.push({ Type: "bind", Source: contentSource, Target: contentPath, ReadOnly: true });
  config.engine.services.worker.fingerprint = containerFingerprint(worker);
  await assert.rejects(adapter().preflight(job, release), /image.*space/i);
  assert.ok(!calls.some(({ path }) => path === "/images/create" || path.endsWith("/stop")));
  config.engine.imageStore.filesystems[1].directories = ["missing-containerd-fixture"];
  await assert.rejects(adapter().preflight(job, release), /image.*structure/i);
});


test("a disk substitution after verified backup prevents the migration container from being created", async t => {
  const { writeFile } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const { engineFixture } = await import("./fixtures/updater-test-engine.mjs");
  const { adapter, calls, controls, root, release, job } = await engineFixture(t);
  const engine = adapter();
  await engine.preflight(job, release);
  await engine.pull(job, release);
  controls.maintenance = true;
  await engine.drain(job);
  job.backup = await engine.backup(job);
  await writeFile(join(root.objects, ".enderchest-storage-id"), "0".repeat(32));
  await assert.rejects(engine.migrate(job, release), /storage identity/i);
  assert.ok(!calls.some(({ path }) => path === "/containers/create"));
  assert.equal(controls.migrationStart, 0);
});


for (const [role, source, mapping] of [
  ["app-status", "/var/run", { type: "none", o: "bind" }],
  ["app-storage", "/run", { type: "none", o: "rbind" }],
  ["gateway-status", "/var", { type: "none", o: "bind" }],
]) {
  test(`a plain named ${role} mount is supported and a hidden host bind is rejected before mutations`, async t => {
    const { engineFixture } = await import("./fixtures/updater-test-engine.mjs");
    const { adapter, calls, controls, release, job, volumes } = await engineFixture(t, { namedVolumeRole: role });
    const name = role === "app-storage" ? "fixture-shared-storage" : "fixture-shared-status";
    const volume = volumes.get(name);
    await adapter().preflight(job, release);
    calls.length = 0;
    volume.Options = { ...mapping, device: source };
    await assert.rejects(adapter().preflight(job, release), /isolated.*volume|volume.*isolated/i);
    assert.ok(calls.some(({ method, path }) => method === "GET" && path === "/volumes/" + name));
    assert.ok(!calls.some(({ path }) => path === "/images/create" || path === "/containers/create" || path.endsWith("/stop")));

    // A recognized attach-time volume name still does not authorize a pull
    // after the registered volume object's backing changes.
    await assert.rejects(adapter().pull(job, release), /isolated.*volume|volume.*isolated/i);
    controls.maintenance = true;
    await assert.rejects(adapter().drain(job), /isolated.*volume|volume.*isolated/i);
    assert.ok(!calls.some(({ path }) => path === "/images/create" || path === "/containers/create" || path.endsWith("/stop")));
  });
}

test("backup reconciliation republishes only verified completion metadata after an interrupted projection", async t => {
  const {engineFixture}=await import("./fixtures/updater-test-engine.mjs");
  const {readFile,rm}=await import("node:fs/promises");
  const {join}=await import("node:path");
  const {adapter,controls,release,job,root}=await engineFixture(t);
  const engine=adapter();
  await engine.preflight(job,release);await engine.pull(job,release);
  controls.maintenance=true;await engine.drain(job);
  job.backup=await engine.backup(job);
  const path=join(root.status,"backup-complete.json");
  await rm(path);
  const result=await engine.reconcile({...job,phase:"backup",inFlight:"backup",maintenance:true});
  assert.equal(result.action,"completed");
  const marker=JSON.parse(await readFile(path,"utf8"));
  assert.deepEqual(Object.keys(marker).sort(),["completedAt","installationId","jobId"]);
  assert.equal(marker.jobId,job.id);
  assert.ok(Number.isFinite(Date.parse(marker.completedAt)));
});
