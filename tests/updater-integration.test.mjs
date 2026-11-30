import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { once } from "node:events";
import { mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import test from "node:test";
import { createController } from "../updater/controller.mjs";
import { createGateway } from "../updater/gateway.mjs";
import { initializeGatewayState } from "../updater/gateway-state.mjs";
import { verifyBackup } from "../updater/backup.mjs";
import { engineFixture } from "./fixtures/updater-test-engine.mjs";

const day = 86_400_000;
async function listen(server) {
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  return "http://127.0.0.1:" + server.address().port;
}
async function integration(t, { manual = false, failMigration = false } = {}) {
  const targetVersion = manual ? "0.1.7" : "0.1.6";
  const f = await engineFixture(t, { targetVersion, failMigration });
  let now = Date.parse("2026-11-30T10:00:00Z");
  const keys = generateKeyPairSync("ed25519");
  const backend = createServer((_req, res) => res.end("fixture files available"));
  const backendUrl = await listen(backend);
  const stateRoot = join(f.root.private, "gateway-state");
  await mkdir(stateRoot);
  await initializeGatewayState(stateRoot);
  const gateway = await createGateway({ backend: backendUrl, statusRoot: f.root.status, stateRoot,
    installationId: f.config.installationId, controlSecret: "e".repeat(64), clock: () => now });
  const publicUrl = await listen(gateway);
  const controlUrl = await listen(gateway.controlServer);
  const config = { ...f.config, format: 1, updaterVersion: "1.0.0", timeZone: "Asia/Kolkata",
    backupDirectory: f.root.backups, trustedKeys: { fixture: keys.publicKey.export({ format: "pem", type: "spki" }) },
    source: { catalogUrl: "https://fixture.invalid/catalog", signatureUrl: "https://fixture.invalid/signature" } };
  const record = (version, publishedAt, image) => ({ ...f.release, version, image,
    publishedAt: new Date(publishedAt).toISOString(), minUpdaterVersion: "1.0.0",
    upgradeFrom: { min: "0.1.5", maxExclusive: version }, notes: "Signed integration fixture" });
  const otherImage = "ghcr.io/jnanasagara/enderchest@sha256:" + "3".repeat(64);
  const records = [record("0.1.6", now - 8 * day, manual ? otherImage : f.target),
    record("0.1.7", now, manual ? f.target : otherImage)];
  const payload = Buffer.from(JSON.stringify({ format: 1, channel: "stable", releases: records }));
  const engine = f.adapter(undefined, { async fetcher(url, options) {
    if (url === "http://app:3000/api/db/health") return Response.json({ ok: true });
    const response = await fetch(url.replace("http://gateway:9001", controlUrl), options);
    const state = await response.clone().json();
    f.controls.maintenance = state.maintenance;
    return response;
  } });
  let controller;
  const dependencies = { engine, clock: () => now, fetchCatalog: async () => ({ payload,
    signature: { keyId: "fixture", signature: sign(null, payload, keys.privateKey).toString("base64") } }) };
  const open = async () => { controller = await createController(config, dependencies); };
  await open();
  t.after(async () => {
    await controller.close(); await gateway.closeGateway();
    backend.closeAllConnections(); await new Promise(resolve => backend.close(resolve));
  });
  const until = async predicate => {
    for (let i = 0; i < 35; i++) {
      const view = await controller.tick();
      if (predicate(view)) return view;
    }
    assert.fail("Integration state not reached: " + JSON.stringify(await controller.snapshot()));
  };
  const before = await readFile(join(f.root.objects, "a.bin"));
  if (!manual) await controller.tick();
  if (manual) {
    // Fresh explicit approval wins over the already pending mature automatic target.
    await controller.submit({ command: "install", jobId: randomUUID(), actorUserId: randomUUID(),
      targetVersion, requestedAt: new Date(now).toISOString(), statusTokenHash: "f".repeat(64) });
  }
  let view = await until(s => s.activeJob?.phase === (manual ? "drain" : "warning"));
  assert.equal(view.activeJob.targetVersion, targetVersion);
  assert.equal(view.activeJob.trigger, manual ? "administrator" : "deadline");
  if (!manual) {
    assert.equal(f.calls.filter(c => c.path.endsWith("/stop")).length, 0);
    const warning = view.activeJob.warningUntil;
    await controller.close(); await open(); // same durable warning, unique worker lock
    view = await controller.tick();
    assert.equal(view.activeJob.warningUntil, warning);
    now += 5 * 60_000;
  }
  await until(s => s.activeJob?.phase === "migrate");
  assert.equal((await fetch(publicUrl + "/files")).status, 503);
  const journal = JSON.parse(await readFile(join(f.root.journal, "state.json")));
  assert.equal(journal.activeJob.backup.verified, true);
  await verifyBackup(f.root.backups, { installationId: config.installationId, jobId: journal.activeJob.id, selection: {version: "0.1.5", image: f.previous} }, journal.activeJob.backup);
  assert.equal(f.controls.migrationStart, 0, "verified backup must precede mutation");
  if (failMigration) {
    await controller.tick(); // runner attempted and failed; durable evidence survives restart
    await controller.close(); await open();
    view = await until(s => s.activeJob?.phase === "recovery-required");
    assert.equal(view.currentVersion, "0.1.5");
    assert.equal((await fetch(publicUrl + "/files")).status, 503);
  } else {
    view = await until(s => !s.activeJob && s.currentVersion === targetVersion);
    assert.equal(view.history.filter(j => j.phase === "completed").length, 1);
    assert.equal((await fetch(publicUrl + "/files")).status, 200);
  }
  assert.equal(f.controls.migrationStart, 1);
  assert.deepEqual(await readFile(join(f.root.objects, "a.bin")), before);
  assert.equal(await readFile(join(f.root.private, "enderchest.env"), "utf8"), "fixture=config");
}
test("signed mature automatic target runs controller, real gateway and HTTP Engine with a durable warning and verified file backup", t => integration(t));
test("fresh signed manual target takes precedence over mature automatic release with one backup and one job", t => integration(t, { manual: true }));
test("interruption after migration attempt remains closed across controller restart and preserves stored objects", t => integration(t, { failMigration: true }));
