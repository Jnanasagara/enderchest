import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { once } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import test from "node:test";
import { createController } from "../updater/controller.mjs";
import { createGateway } from "../updater/gateway.mjs";
import { initializeGatewayState } from "../updater/gateway-state.mjs";
import { runManagedOperation } from "../scripts/managed-operations.mjs";
import { verifiedRecoverySelection, runRecovery } from "../scripts/bootstrap-helper.mjs";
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
    await controller.close(); // local stop releases the same worker flock
    const held = await readFile(join(f.root.journal, "state.json"));
    const status = await readFile(join(f.root.status, "public-notice.json"));
    const worker = f.services.get("worker");
    const original = structuredClone([...f.services.values()]);
    const helpers = [];
    const docker = {
      info: async () => ({ID: config.engine.dockerId}),
      container: async id => helpers.find(c => c.Id === id) ?? f.look(id),
      json: async (_method, path) => {
        if (path.endsWith("/stop?t=-1")) {assert.equal(path,`/containers/${worker.Id}/stop?t=-1`);worker.State = {Running:false,Status:"exited",ExitCode:0}; return;}
        assert.ok(path.endsWith("/wait")); return {StatusCode:0};
      },
      start: async id => {
        assert.ok(id === worker.Id || helpers.some(c=>c.Id===id), "Live application services must not be started by recovery");
        if(id === worker.Id) worker.State = {Running:true,Status:"running"};
      },
      create: async (name, spec) => {
        assert.deepEqual(spec.Cmd, ["scripts/bootstrap-helper.mjs", helpers.length % 2 ? "recovery" : "recovery-image"]);
        assert.equal(spec.Image, plan.release.worker);
        // Execute the actual archive authentication reached by this helper.
        assert.deepEqual(await verifiedRecoverySelection(f.root.backups, journal.activeJob.id, config.installationId),
          {format:1,installationId:config.installationId,version:"0.1.5", image:f.previous});
        if (spec.Cmd[1] === "recovery") {
          const restored = [], created = new Map();
          const isolatedDocker = {
            image: async () => ({RepoDigests:[f.previous]}),
            container: async id => created.get(id) ?? null,
            json: async (method,path,input) => {
              if(method === "GET") {const e=new Error("absent");e.status=404;throw e;}
              assert.ok(path === "/volumes/create" || path === "/networks/create");
              assert.match(input.Name,/^enderchest-recovery-[0-9a-f-]{36}(?:-(?:postgres|meta|objects))?$/);
              restored.push(input); return {};
            },
            create: async (name,input) => {
              assert.match(name,/^enderchest-(?:recovery|bootstrap)-[0-9a-f-]{36}/);
              const id=(created.size+10).toString(16).padStart(64,"0");
              created.set(id,{Id:id,Name:"/"+name,Config:input,State:{Running:false,Health:{Status:"healthy"}},
                NetworkSettings:{Ports:{"3000/tcp":[{HostPort:"49123"}]}}});
              for(const m of input.HostConfig.Mounts) {
                if(m.Type === "bind") assert.equal(m.ReadOnly,true);
                else assert.match(m.Source,/^enderchest-recovery-/);
              }
              restored.push(input); return {Id:id};
            },
            start: async id => {const c=created.get(id); c.State.Running=true; if(c.Config.Cmd?.[1] === "restore") c.State.Running=false;},
            stop: async id => assert.ok(created.has(id)), exec: async id => assert.ok(created.has(id)), remove: async id => assert.ok(created.has(id)),
            logs: async () => Buffer.from(""),
          };
          const originalJson=isolatedDocker.json;
          isolatedDocker.json=async (method,path,input) => path.endsWith("/wait") ? {StatusCode:0} : originalJson(method,path,input);
          await runRecovery(plan,journal.activeJob.id,true,{docker:isolatedDocker,backupRoot:f.root.backups});
          assert.equal(restored.filter(c=>c.Labels?.["com.docker.compose.service"] === "app").length,1);
          assert.equal(new Set(restored.filter(c=>c.Name).map(c=>c.Name.match(/^enderchest-recovery-[0-9a-f-]{36}/)[0])).size,1);
        }
        const c={Id:(helpers.length+7).toString(16).padStart(64,"0"),Name:"/"+name,Config:spec,State:{Running:false}};
        helpers.push(c); return {Id:c.Id};
      },
      logs: async () => Buffer.from("verified isolated recovery fixture\n"),
      remove: async id => assert.ok(helpers.some(c=>c.Id===id), "Only the one-shot helper may be removed"),
    };
    const plan={stage:"active",installationId:config.installationId,platform:config.platform,
      release:{worker:worker.Config.Image},originals:{app:{image:f.previous}},pgImage:"postgres-fixture",garageImage:"garage-fixture",
      services:Object.fromEntries(["app","postgres","garage"].map(role=>[role,{environment:{}}])),
      managed:{services:Object.fromEntries(["app","postgres","garage"].map(role=>[role,{}])),networks:{managed:{name:"fixture"}}},paths:{backups:f.root.backups,private:f.root.private}};
    const savedJob=process.env.ENDER_RECOVERY_JOB;
    process.env.ENDER_RECOVERY_JOB=journal.activeJob.id;
    try {
      for (const partial of [false,true]) {
        if (partial) {
          // Registered names may be absent or refer to a partially replaced target.
          f.services.get("app").Name="/fixture-app-preserved";
          f.services.get("cleanup").Config.Image=f.target;
        }
        const oldApp=structuredClone(f.services.get("app")), oldCleanup=structuredClone(f.services.get("cleanup"));
        for (const command of ["recovery-image","recovery"]) await runManagedOperation(command,plan,config,docker);
        assert.deepEqual(f.services.get("app"),oldApp);
        assert.deepEqual(f.services.get("cleanup"),oldCleanup);
      }
      assert.equal(helpers.length,4);
      assert.deepEqual(await readFile(join(f.root.journal,"state.json")),held);
      assert.deepEqual(await readFile(join(f.root.status,"public-notice.json")),status);
      for(const role of ["postgres","garage","gateway"]) {
        const old=original.find(c=>c.Name==="/fixture-"+role);
        assert.deepEqual(f.services.get(role),old);
      }
      // Idle drills remain available; malformed holds never gain this permission.
      const state=JSON.parse(held);
      await writeFile(join(f.root.journal,"state.json"),JSON.stringify({...state,activeJob:{...state.activeJob,maintenance:false}}));
      await assert.rejects(runManagedOperation("recovery",plan,config,docker),/Invalid active updater job/);
      assert.equal(helpers.length,4);
      await writeFile(join(f.root.journal,"state.json"),JSON.stringify({...state,activeJob:null}));
      await runManagedOperation("recovery-image",plan,config,docker);
      await writeFile(join(f.root.journal,"state.json"),held);
      await writeFile(join(f.root.journal,"manual-backup.json"),"{}");
      for(const command of ["recovery-image","recovery"]) await assert.rejects(runManagedOperation(command,plan,config,docker),/unfinished/);
      assert.equal(helpers.length,5);
    } finally {
      if(savedJob===undefined) delete process.env.ENDER_RECOVERY_JOB; else process.env.ENDER_RECOVERY_JOB=savedJob;
    }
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
