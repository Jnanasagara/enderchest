import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { link, mkdir, mkdtemp, readFile, rm, readdir, symlink, truncate, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { createController } from "../updater/controller.mjs";

const keys = generateKeyPairSync("ed25519");
const day = 86400000;
const hour = 3600000;
const date = Date.parse("2026-11-22T09:00:00Z");
const iso = n => new Date(n).toISOString();
const json = async path => JSON.parse(await readFile(path));
function release(version, when) {
  return {version, publishedAt:iso(when), image:"ghcr.io/jnanasagara/enderchest@sha256:"+"a".repeat(64),
    platforms:["linux/amd64"],minUpdaterVersion:"1.0.0",upgradeFrom:{min:"0.1.5",maxExclusive:version},
    migrations:[{name:"001_start.sql",sha256:"a".repeat(64)}], objectFormat:"garage-v1",
    notes:"<b>Release</b>"+"x".repeat(300)};
}
const first = release("0.1.6",date);
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(),"ec-controller-"));
  const paths = Object.fromEntries(["requests","journal","status"].map(k => [k,join(root,k)]));
  const config = {format:1,installationId:randomUUID(),currentVersion:"0.1.5",updaterVersion:"1.0.0",
    platform:"linux/amd64",trustedKeys:{release:keys.publicKey.export({format:"pem",type:"spki"})},
    paths,backupDirectory:"C:\\Backups",source:{catalogUrl:"https://example.invalid/releases",
      signatureUrl:"https://example.invalid/releases.sig"},engine:{}};
  const fx = {config,root,now:date,records:[first],calls:[],fetches:0};
  const engine = {};
  for (const step of ["preflight","pull","drain","backup","migrate","startCandidate","verify","commit","resume","rollback","reconcile"]) {
    engine[step] = async (job, release) => {
      fx.calls.push(step);
      const persisted = await json(join(paths.journal,"state.json"));
      assert.equal(persisted.activeJob.id,job.id);
      if (step === "reconcile") {
        assert.equal(persisted.activeJob.reconciling,true);
        return fx.proof ?? {action:"continue"};
      }
      assert.equal(persisted.activeJob.inFlight,step);
      if (fx.fail === step) throw Error("PRIVATE_TOKEN and /secret/file");
      if (step === "backup") return {verified:true,id:"backup-1"};
      if (step === "migrate") {
        assert.deepEqual(job.backup,{verified:true,id:"backup-1"});
        return {appliedMigrations:release.migrations.map(migration => migration.name)};
      }
    };
  }
  const dependencies = {engine,clock:() => fx.now,fetchCatalog:async () => {
    fx.fetches++;
    await fx.beforeFetch?.();
    if (fx.offline) throw Error("PRIVATE_TOKEN");
    const payload = Buffer.from(JSON.stringify({format:1,channel:"stable",releases:fx.records}));
    return {payload,signature:{keyId:"release",signature:sign(null,payload,keys.privateKey).toString("base64")}};
  }};
  fx.open = async () => {fx.controller = await createController(config,dependencies)};
  fx.restart = async () => {await fx.controller.close();await fx.open()};
  fx.until = async predicate => {
    for(let i=0;i<25;i++){
      const view = await fx.controller.tick();
      if(predicate(view)) return view;
    }
    throw Error("Expected state was never reached");
  };
  fx.request = (command="install") => ({command,jobId:randomUUID(),actorUserId:randomUUID(),requestedAt:iso(fx.now),
    ...(command==="install"?{targetVersion:first.version,statusTokenHash:"b".repeat(64)}:{})});
  await fx.open();
  t.after(async () => {await fx.controller.close(); await rm(root,{recursive:true,force:true})});
  return fx;
}
test("competing workers and overlapping ticks cannot execute duplicate approvals", async t => {
  const f = await fixture(t);
  await assert.rejects(f.open());
  const a = f.request(), b = f.request();
  await f.controller.submit(a);
  await f.controller.submit(b);
  await Promise.all([f.controller.tick(),f.controller.tick()]);
  const result = await f.until(s => s.currentVersion === first.version && !s.activeJob);
  assert.equal(f.calls.filter(x=>x==="migrate").length,1);
  assert.equal(result.history.filter(j=>j.phase==="completed").length,1);
  const id = result.history.find(j=>j.phase==="completed").id;
  const auth = await json(join(f.config.paths.status,"status-auth.json"));
  assert.deepEqual(auth[id],[{hash:a.statusTokenHash,expiresAt:iso(f.now+3*day)}]);
  assert.doesNotMatch(JSON.stringify(result),/bbbbbbbb|actorUserId|trustedKeys|verified|\/secret/);
  await f.restart();
  assert.equal((await f.controller.snapshot()).currentVersion,first.version);
  await f.controller.submit({...a,statusTokenHash:"c".repeat(64)});
  await f.controller.tick();
  assert.deepEqual((await json(join(f.config.paths.status,"status-auth.json")))[a.jobId],[{hash:a.statusTokenHash,expiresAt:iso(f.now+3*day)}]);
});
test("earliest omitted signed target reaches its deadline, warns all users and survives restart", async t => {
  const f = await fixture(t);
  await f.controller.tick();
  f.now += 6*day;
  f.records = [release("0.1.7",f.now)];
  let s = await f.controller.tick();
  assert.equal(s.availableRelease.version,"0.1.7");
  assert.ok(s.availableRelease.notes.length <= 256);
  assert.doesNotMatch(s.availableRelease.notes,/[<>]/);
  assert.deepEqual(s.automaticRelease,{version:"0.1.6",deadline:iso(date+7*day)});
  await f.restart();
  f.now = date+7*day;
  s = await f.until(s => s.activeJob?.phase==="warning");
  assert.equal(s.activeJob.trigger,"deadline");
  assert.equal(s.activeJob.targetVersion,"0.1.6");
  assert.equal(s.activeJob.warningUntil,iso(f.now+300000));
  assert.deepEqual(await json(join(f.config.paths.status,"public-notice.json")),{maintenance:false,startsAt:s.activeJob.warningUntil});
  const id = s.activeJob.id;
  f.now += 299999;
  await f.restart();
  s = await f.controller.tick();
  assert.equal(s.activeJob.id,id);
  assert.ok(f.calls.includes("reconcile"));
  assert.ok(!f.calls.includes("drain"));
  f.now++;
  await f.until(s => s.activeJob?.phase==="backup");
  assert.deepEqual(await json(join(f.config.paths.status,"public-notice.json")),{maintenance:true,startsAt:null});
  s = await f.until(s => s.currentVersion==="0.1.6" && !s.activeJob);
  assert.deepEqual(await json(join(f.config.paths.status,"public-notice.json")),{maintenance:false,startsAt:null});
  assert.equal(s.availableRelease.version,"0.1.7");
});
test("offline or changed signed catalog blocks automatic creation, with hourly retry",async t=>{
  const f = await fixture(t);
  await f.controller.tick();
  f.now += 7*day;
  f.offline=true;
  let s=await f.controller.tick();
  assert.equal(s.activeJob,null);
  assert.equal(s.checkedAt,iso(date));
  assert.ok(s.lastCheckError);
  assert.doesNotMatch(s.lastCheckError,/PRIVATE/);
  const n=f.fetches;
  f.now+=hour-1;
  await f.controller.tick();
  assert.equal(f.fetches,n);
  f.now++;
  f.offline=false;
  f.records=[{...first,notes:"replaced"}];
  s=await f.controller.tick();
  assert.equal(s.activeJob,null);
  assert.ok(s.lastCheckError);
  f.now+=hour;
  f.records=[first];
  s=await f.controller.tick();
  assert.equal(s.activeJob.trigger,"deadline");
});
test("a clock regression exceeding five minutes blocks a deadline even on a fresh check",async t=>{
  const f=await fixture(t);
  f.now+=8*day;
  f.offline=true;
  await f.controller.tick();
  await f.restart();
  f.offline=false;
  f.now-=300001;
  await f.controller.submit(f.request("check"));
  const s=await f.controller.tick();
  assert.equal(s.checkedAt,iso(f.now));
  assert.equal(s.activeJob,null);
  assert.ok(s.lastCheckError);
});
test("preflight failure waits one hour even after restart and redacts adapter errors",async t=>{
  const f=await fixture(t);
  f.now+=8*day;
  f.fail="preflight";
  let s=await f.until(s=>s.history.some(j=>j.phase==="failed"));
  assert.doesNotMatch(JSON.stringify(s),/PRIVATE_TOKEN|secret\/file/);
  await f.restart();
  f.now+=hour-1;
  s=await f.controller.tick();
  assert.equal(s.activeJob,null);
  f.now++;
  f.fail=null;
  s=await f.controller.tick();
  assert.equal(s.activeJob.trigger,"deadline");
});
test("ambiguous migration is held through restart, safe reconciliation never repeats migration",async t=>{
  const f=await fixture(t);
  await f.controller.submit(f.request());
  await f.until(s=>s.activeJob?.phase==="migrate");
  f.fail="migrate";
  let s=await f.until(s=>s.activeJob?.phase==="recovery-required");
  assert.equal(f.calls.filter(x=>x==="migrate").length,1);
  await f.restart();
  await f.controller.submit(f.request());
  s=await f.controller.tick();
  assert.equal(s.activeJob.phase,"recovery-required");
  assert.equal(f.calls.filter(x=>x==="migrate").length,1);
});
test("a restart after mutation uses explicit evidence of completed migration",async t=>{
  const f=await fixture(t);
  await f.controller.submit(f.request());
  await f.until(s=>s.activeJob?.phase==="migrate");
  await f.controller.close();
  const path=join(f.config.paths.journal,"state.json");
  const state=await json(path);
  state.activeJob.inFlight="migrate";
  await writeFile(path,JSON.stringify(state));
  f.proof={action:"completed",step:"migrate",result:{appliedMigrations:["001_start.sql"]}};
  await f.open();
  await f.until(s=>s.currentVersion===first.version && !s.activeJob);
  assert.equal(f.calls.filter(x=>x==="migrate").length,0);
  assert.ok(f.calls.includes("startCandidate"));
});

test("a missing journal cannot reinitialize an installation in maintenance", async t => {
  const f = await fixture(t);
  await f.controller.submit(f.request());
  await f.until(view => view.activeJob?.phase === "migrate");
  await f.controller.close();
  const calls = [...f.calls];
  await unlink(join(f.config.paths.journal, "state.json"));
  await assert.rejects(f.open(), /journal/i);
  assert.deepEqual(await json(join(f.config.paths.status, "public-notice.json")), {
    maintenance: true, startsAt: null,
  });
  assert.deepEqual(f.calls, calls);
});

test("archived release evidence prevents a missing journal from creating a fresh installation", async t => {
  const f = await fixture(t);
  await f.controller.tick();
  await f.controller.close();
  await unlink(join(f.config.paths.journal, "state.json"));
  for (const name of await readdir(f.config.paths.status)) await unlink(join(f.config.paths.status, name));
  await assert.rejects(f.open(), /journal/i);
  assert.deepEqual(f.calls, []);
});

test("a migration boundary without verified backup or maintenance fails closed", async t => {
  const f = await fixture(t);
  await f.controller.submit(f.request());
  await f.until(view => view.activeJob?.phase === "migrate");
  await f.controller.close();
  const calls = [...f.calls];
  const path = join(f.config.paths.journal, "state.json");
  const state = await json(path);
  const healthy = structuredClone(state.activeJob);
  for (const invalid of [{backup: null}, {maintenance: false}, {appliedMigrations: ["999_untrusted.sql"]}]) {
    state.activeJob = {...healthy, ...invalid};
    await writeFile(path, JSON.stringify(state));
    await assert.rejects(f.open(), /invalid active updater job/i);
  }
  assert.deepEqual(await json(join(f.config.paths.status, "public-notice.json")), {
    maintenance: true, startsAt: null,
  });
  assert.deepEqual(f.calls, calls);
});

test("a restored deadline job still requires a target that was due when it was created", async t => {
  const f = await fixture(t);
  f.now += 7 * day;
  const unaged = release("0.1.7", f.now);
  f.records = [first, unaged];
  const view = await f.until(snapshot => snapshot.activeJob?.phase === "warning");
  assert.equal(view.activeJob.targetVersion, first.version);
  const path = join(f.config.paths.journal, "state.json");
  const warningState = await json(path);

  // The next boundary was recorded after the replacement target matured,
  // but its original creation time still identifies the deadline decision.
  f.now += 7 * day;
  await f.until(snapshot => snapshot.activeJob?.phase === "drain");
  await f.controller.close();
  const drainState = await json(path);
  const calls = [...f.calls];
  for (const state of [warningState, drainState]) {
    f.now = state.maxClock;
    state.activeJob.targetVersion = unaged.version;
    await writeFile(path, JSON.stringify(state));
    await assert.rejects(f.open(), /invalid active updater job/i);
  }
  assert.deepEqual(f.calls, calls);
});

test("a rolled-back automatic target leaves the next eligible signed release due", async t => {
  const f = await fixture(t);
  const newest = {...release("0.1.7", date), migrations: []};
  f.records = [first, newest];
  f.now += 8 * day;
  const warning = await f.until(view => view.activeJob?.phase === "warning");
  assert.equal(warning.activeJob.targetVersion, newest.version);
  f.fail = "startCandidate";
  f.proof = {action: "rollback"};
  f.now += 300000;
  const rolledBack = await f.until(view => !view.activeJob && view.history[0]?.phase === "rolled-back");
  assert.equal(rolledBack.availableRelease.version, newest.version);
  assert.deepEqual(rolledBack.automaticRelease, {version: first.version, deadline: iso(date + 7 * day)});
  f.fail = null;
  await f.restart();
  const next = await f.controller.tick();
  assert.equal(next.activeJob?.targetVersion, first.version);
  assert.equal(next.activeJob?.trigger, "deadline");
});

test("expired capabilities stay pruned after a clock rollback and a restart", async t => {
  const f = await fixture(t);
  const request = f.request();
  await f.controller.submit(request);
  await f.until(view => view.currentVersion === first.version && !view.activeJob);
  const watch = {...f.request("check"), command: "watch", targetJobId: request.jobId, statusTokenHash: "d".repeat(64)};
  await f.controller.submit(watch);
  await f.controller.tick();
  const authPath = join(f.config.paths.status, "status-auth.json");
  assert.equal((await json(authPath))[request.jobId].length, 2);

  f.now += 3 * day + hour;
  await f.controller.tick();
  assert.deepEqual(await json(authPath), {});
  f.now -= 2 * hour;
  await f.restart();
  const blockedWatch = {...watch, jobId: randomUUID(), requestedAt: iso(f.now), statusTokenHash: "e".repeat(64)};
  await f.controller.submit(blockedWatch);
  await f.controller.tick();
  assert.deepEqual(await json(authPath), {});
  const journal = await readFile(join(f.config.paths.journal, "state.json"), "utf8");
  for (const hash of [request.statusTokenHash, watch.statusTokenHash, blockedWatch.statusTokenHash]) {
    assert.ok(!journal.includes(hash));
  }
});

test("observed capability expiry is published before a held catalog fetch", async t => {
  const f = await fixture(t);
  const approval = f.request();
  await f.controller.submit(approval);
  await f.until(view => view.currentVersion === first.version && !view.activeJob);
  const authPath = join(f.config.paths.status, "status-auth.json");
  const journalPath = join(f.config.paths.journal, "state.json");
  assert.equal((await json(authPath))[approval.jobId][0].hash, approval.statusTokenHash);

  let entered;
  let resume;
  const started = new Promise(resolve => { entered = resolve; });
  const held = new Promise(resolve => { resume = resolve; });
  f.beforeFetch = () => {
    entered();
    return held;
  };
  f.now += 3 * day + hour;
  await f.controller.submit(f.request("check"));
  const refresh = f.controller.tick();
  try {
    await Promise.race([started, refresh.then(() => { throw new Error("Expected a held catalog fetch"); })]);
    assert.equal((await json(journalPath)).history[0].approvalGrant, null);
    f.now -= 2 * hour;
    assert.deepEqual(await json(authPath), {});
  } finally {
    resume();
    await refresh;
  }
});
test("unsigned historic observation cannot authorize an omitted release",async t=>{
  const f=await fixture(t);
  await f.controller.tick();
  await f.controller.close();
  const dir=join(f.config.paths.journal,"catalogs");
  const files=await readdir(dir);
  assert.ok(files.length>0);
  await writeFile(join(dir,files[0]),"{}");
  f.records=[];
  f.now+=8*day;
  await assert.rejects(f.open());
  assert.equal(f.calls.length,0);
});

test("the retained signed catalog archive has a disk budget across restarts", async t => {
  const f = await fixture(t);
  await f.controller.close();
  const interruptedWrite = join(f.config.paths.journal, "catalogs", "." + randomUUID() + ".tmp");
  await writeFile(interruptedWrite, "");
  await truncate(interruptedWrite, 64 * 1024 * 1024);
  await f.open();
  const view = await f.controller.tick();
  assert.equal(view.checkedAt, null);
  assert.ok(view.lastCheckError);
  assert.deepEqual(await readdir(join(f.config.paths.journal, "catalogs")), [basename(interruptedWrite)]);
});
test("a malformed or linked queue entry cannot issue an install or block a valid check",async t=>{
  const f=await fixture(t);
  const req=f.request();
  const secret=join(f.root,"fake-request");
  await writeFile(secret,JSON.stringify(req));
  await symlink(secret,join(f.config.paths.requests,req.jobId+".json"));
  await writeFile(join(f.config.paths.requests,randomUUID()+".json"),"{");
  await f.controller.submit(f.request("check"));
  const s=await f.controller.tick();
  assert.equal(s.activeJob,null);
  assert.equal(s.checkedAt,iso(f.now));
  assert.deepEqual(await json(secret),req);
});

test("a tick leaves a request intact while its publisher still holds the temporary hard link", async t => {
  const f = await fixture(t);
  const request = f.request();
  const pending = join(f.config.paths.requests, request.jobId + ".json");
  const temporary = join(f.config.paths.requests, "." + randomUUID() + ".tmp");
  await writeFile(temporary, JSON.stringify(request));
  await link(temporary, pending);
  assert.equal((await f.controller.tick()).activeJob, null);
  await unlink(temporary);
  assert.equal((await f.controller.tick()).activeJob?.id, request.jobId);
});

test("watch capabilities are bounded, retain the approver, and never create or retarget jobs",async t=>{
  const f=await fixture(t);
  const req=f.request();
  await f.controller.submit(req);
  await f.controller.tick();
  for(let n=1;n<=10;n++){
    await f.controller.submit({...f.request("check"),command:"watch",targetJobId:req.jobId,
      statusTokenHash:n.toString(16).padStart(64,"0")});
  }
  await f.controller.submit({...f.request("check"),command:"watch",targetJobId:randomUUID(),
    statusTokenHash:"d".repeat(64)});
  const s=await f.controller.tick();
  assert.equal(s.activeJob.id,req.jobId);
  const auth=await json(join(f.config.paths.status,"status-auth.json"));
  assert.deepEqual(Object.keys(auth),[req.jobId]);
  assert.equal(auth[req.jobId].length,8);
  assert.deepEqual(auth[req.jobId][0],{hash:req.statusTokenHash,expiresAt:iso(f.now+3*day)});
  assert.equal(new Set(auth[req.jobId].map(grant=>grant.hash)).size,8);
  assert.doesNotMatch(JSON.stringify(s),/statusTokenHash|targetJobId/);
});

test("verified online abort remains available and schedules a durable bounded retry", async t => {
  const f = await fixture(t);
  await f.controller.submit(f.request());
  const active = await f.controller.tick();
  assert.equal(active.activeJob.phase, "preflight");
  await f.controller.close();
  const journalPath = join(f.config.paths.journal, "state.json");
  const journal = await json(journalPath);
  journal.activeJob.inFlight = "preflight";
  await writeFile(journalPath, JSON.stringify(journal));
  f.proof = { action: "abort-online", step: "preflight" };
  await f.open();
  const result = await f.controller.tick();
  assert.equal(result.activeJob, null);
  assert.equal(result.history.at(0).phase, "failed");
  assert.equal((await json(join(f.config.paths.status, "public-notice.json"))).maintenance, false);
  assert.equal((await json(journalPath)).retryAfter, f.now + hour);
});

test("an online-abort proof cannot override a drain interrupted during maintenance", async t => {
  const f = await fixture(t);
  await f.controller.submit(f.request());
  await f.until(s => s.activeJob?.phase === "drain");
  await f.controller.close();
  const journalPath = join(f.config.paths.journal, "state.json");
  const journal = await json(journalPath);
  journal.activeJob.inFlight = "drain";
  await writeFile(journalPath, JSON.stringify(journal));
  f.proof = { action: "abort-online", step: "drain" };
  await f.open();
  assert.equal((await f.controller.tick()).activeJob.phase, "recovery-required");
  assert.equal((await json(join(f.config.paths.status, "public-notice.json"))).maintenance, true);
});

test("latest verified release reports manual upgrade while an older signed target remains available", async t => {
  const f = await fixture(t);
  f.records = [first, {
    ...release("0.1.7", date), minUpdaterVersion: "1.1.0",
    notes: "<release> Upgrade the host updater first.",
  }];
  const snapshot = await f.controller.tick();
  assert.equal(snapshot.availableRelease.version, "0.1.6");
  assert.deepEqual(snapshot.latestRelease, {
    version: "0.1.7", notes: "release Upgrade the host updater first.",
    publishedAt: iso(date), compatibility: "manual", reason: "updater",
  });
  assert.equal((await f.controller.snapshot()).latestRelease.version, "0.1.7");
  assert.doesNotMatch(JSON.stringify(snapshot.latestRelease), /sha256|migrations|upgradeFrom/);
});

test("history projects the original signed deadline, job start, and configured host zone across restart", async t => {
  const f = await fixture(t);
  assert.equal((await f.controller.snapshot()).timeZone, "UTC");
  f.config.timeZone = "America/New_York";
  await f.restart();
  f.now += day;
  const known = f.request();
  const unknown = { ...f.request(), targetVersion: "9.2.3" };
  await f.controller.submit(known);
  await f.controller.submit(unknown);
  await f.until(snapshot => snapshot.history.some(job => job.id === known.jobId));
  await f.restart();
  const snapshot = await f.controller.snapshot();
  assert.equal(snapshot.timeZone, "America/New_York");
  const signed = snapshot.history.find(job => job.id === known.jobId);
  assert.equal(signed.createdAt, "2026-11-23T09:00:00.000Z");
  assert.equal(signed.deadline, "2026-11-29T09:00:00.000Z");
  const rejected = snapshot.history.find(job => job.id === unknown.jobId);
  assert.equal(rejected.phase, "failed");
  assert.equal(Object.hasOwn(rejected, "deadline"), false);
});

test("consumed queue receipts preserve exact identity after file removal and journal restart", async t => {
  const f = await fixture(t);
  const request = f.request();
  await f.controller.submit(request);
  await f.until(snapshot => snapshot.activeJob?.id === request.jobId);
  assert.deepEqual(await readdir(f.config.paths.requests), []);
  const receiptFile = join(f.config.paths.status, "request-receipts.json");
  const digest = createHash("sha256").update(JSON.stringify([
    "install", request.jobId, request.actorUserId, request.targetVersion, request.statusTokenHash,
  ])).digest("hex");
  const expected = { installationId: f.config.installationId, receipts: { [request.jobId]: digest } };
  assert.deepEqual(await json(receiptFile), expected);
  await f.restart();
  assert.deepEqual(await json(receiptFile), expected);
  assert.doesNotMatch(JSON.stringify(await f.controller.snapshot()), new RegExp(digest));
});

test("receipt publication failure leaves the exact queue file until restart republishes its durable receipt", async t => {
  const f = await fixture(t);
  const request = f.request();
  const receiptPath = join(f.config.paths.status, "request-receipts.json");
  await unlink(receiptPath);
  await mkdir(receiptPath);
  await f.controller.submit(request);
  await assert.rejects(f.controller.tick(), { code: "EISDIR" });
  const state = await json(join(f.config.paths.journal, "state.json"));
  assert.equal(state.consumed[request.jobId], true);
  assert.match(state.requestReceipts[request.jobId], /^[0-9a-f]{64}$/);
  assert.deepEqual(await readdir(f.config.paths.requests), [request.jobId + ".json"]);
  await rm(receiptPath, { recursive: true });
  await f.restart();
  assert.equal((await json(receiptPath)).receipts[request.jobId], state.requestReceipts[request.jobId]);
  await f.controller.tick();
  assert.deepEqual(await readdir(f.config.paths.requests), []);
});

test("the receipt window keeps 256 requests and an evicted watch nonce cannot grant a second bearer", async t => {
  const f = await fixture(t);
  f.now += 7 * day;
  const warning = await f.until(snapshot => snapshot.activeJob?.phase === "warning");
  const jobId = warning.activeJob.id;
  const watch = { ...f.request("check"), command: "watch", targetJobId: jobId, statusTokenHash: "c".repeat(64) };
  await f.controller.submit(watch);
  await f.controller.tick();
  const requests = Array.from({ length: 255 }, () => f.request("check"));
  await Promise.all(requests.map(request => f.controller.submit(request)));
  const receiptPath = join(f.config.paths.status, "request-receipts.json");
  for (let tick = 0; tick < 3 && (await readdir(f.config.paths.requests)).length; tick++) await f.controller.tick();
  assert.equal((await readdir(f.config.paths.requests)).length, 0);
  const original = Object.keys((await json(receiptPath)).receipts);
  assert.equal(original.length, 256);
  assert.equal(original[0], watch.jobId);
  const newest = f.request("check");
  await f.controller.submit(newest);
  for (let tick = 0; tick < 3 && (await readdir(f.config.paths.requests)).length; tick++) await f.controller.tick();
  assert.equal((await readdir(f.config.paths.requests)).length, 0);
  assert.deepEqual(Object.keys((await json(receiptPath)).receipts), [...original.slice(1), newest.jobId]);
  const state = await json(join(f.config.paths.journal, "state.json"));
  assert.equal(state.consumed[watch.jobId], true);
  const authPath = join(f.config.paths.status, "status-auth.json");
  const originalGrants = (await json(authPath))[jobId];
  assert.equal(originalGrants[0].hash, watch.statusTokenHash);
  await f.controller.submit({ ...watch, statusTokenHash: "d".repeat(64) });
  await f.controller.tick();
  assert.deepEqual(await readdir(f.config.paths.requests), []);
  assert.deepEqual((await json(authPath))[jobId], originalGrants);
});

test("managed operations leave a known active update running without STOP or coordinator creation", async t => {
  const {runManagedOperation}=await import("../scripts/managed-operations.mjs");
  const f=await fixture(t);
  await f.controller.tick();
  f.now+=7*day;
  await f.until(state=>state.activeJob?.phase==="warning");
  f.config.engine.dockerId="fixture-engine";
  const calls=[];
  const docker={info:async()=>({ID:"fixture-engine"}),
    json:async()=>calls.push("STOP"),stop:async()=>calls.push("STOP"),create:async()=>calls.push("create"),start:async()=>calls.push("start")};
  for(const operation of ["start","publish","backup","recovery-image","recovery"]) {
    await assert.rejects(runManagedOperation(operation,{stage:"active"},f.config,docker),/active job/);
  }
  assert.deepEqual(calls,[]);
  const busy=await json(join(f.config.paths.journal,"state.json"));
  assert.equal(busy.activeJob.phase,"warning");
  await f.controller.close();
  await writeFile(join(f.config.paths.journal,"state.json"),JSON.stringify({...busy,activeJob:null}));
  await writeFile(join(f.config.paths.journal,"manual-backup.json"),"{}");
  for(const operation of ["start","backup","recovery-image","recovery"]) {
    await assert.rejects(runManagedOperation(operation,{stage:"active"},f.config,docker),/unfinished/);
  }
  assert.deepEqual(calls,[]);
});

test("a job that appears during graceful worker stop is refused under flock and restarts the worker", async t => {
  const {runManagedOperation}=await import("../scripts/managed-operations.mjs");
  const {engineFixture}=await import("./fixtures/updater-test-engine.mjs");
  const {cp}=await import("node:fs/promises");
  const f=await fixture(t);
  await f.controller.tick();
  f.now+=7*day;
  await f.until(state=>state.activeJob?.phase==="warning");
  const busy=await json(join(f.config.paths.journal,"state.json"));
  await f.controller.close();
  const registered=await engineFixture(t);
  const config={...f.config,...registered.config};
  busy.installationId=config.installationId;
  const statePath=join(config.paths.journal,"state.json");
  await writeFile(statePath,JSON.stringify({...busy,activeJob:null}));
  await cp(join(f.config.paths.journal,"catalogs"),join(config.paths.journal,"catalogs"),{recursive:true});
  const calls=[],worker=registered.services.get("worker");
  const docker={info:async()=>({ID:config.engine.dockerId}),container:async id=>[...registered.services.values()].find(c=>c.Id===id || c.Name==="/"+id),
    json:async(method,path)=>{
      calls.push(method+" "+path);
      assert.equal(path,`/containers/${worker.Id}/stop?t=-1`);
      worker.State={Running:false,Status:"exited",ExitCode:0};
      await writeFile(statePath,JSON.stringify(busy));
    },
    start:async id=>calls.push("start:"+id),create:async()=>calls.push("create")};
  for (const operation of ["start","recovery-image","recovery"]) {
    await writeFile(statePath,JSON.stringify({...busy,activeJob:null}));
    worker.State={Running:true,Status:"running",ExitCode:0};
    calls.length=0;
    await assert.rejects(runManagedOperation(operation,{stage:"active",installationId:config.installationId,
      release:{worker:worker.Config.Image}},config,docker),/active job/);
    assert.deepEqual(calls,[`POST /containers/${worker.Id}/stop?t=-1`,"start:"+worker.Id]);
  }
});
