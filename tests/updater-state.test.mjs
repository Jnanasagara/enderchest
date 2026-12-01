import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { atomicWriteJson, enqueueRequest, loadConfig, readRequest } from "../updater/state.mjs";

const key = generateKeyPairSync("ed25519");
const pub = key.publicKey.export({type:"spki",format:"pem"});
const priv = key.privateKey.export({type:"pkcs8",format:"pem"});

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "ec-state-"));
  t.after(() => rm(dir, {recursive:true, force:true}));
  return dir;
}
function request() {
  return {command:"install", jobId:randomUUID(), actorUserId:randomUUID(),
    requestedAt:"2026-11-29T04:00:00Z", targetVersion:"1.2.3", statusTokenHash:"b".repeat(64)};
}
test("loads validated controller config, rejecting unused private keys and overlapping mounts", async t => {
  const dir = await fixture(t);
  const file = join(dir,"config.json");
  const paths = Object.fromEntries(["requests","journal","status"].map(k => [k,join(dir,k)]));
  const config = {format:1,installationId:randomUUID(),currentVersion:"0.1.5",updaterVersion:"1.0.0",
    platform:"linux/amd64",trustedKeys:{release:pub},paths,backupDirectory:"C:\\Backups",
    source:{catalogUrl:"https://example.invalid/catalog",signatureUrl:"https://example.invalid/sig"},engine:{}};
  await atomicWriteJson(file,config);
  assert.deepEqual(await loadConfig(file), config);
  const zoned = { ...config, timeZone: "America/New_York" };
  await atomicWriteJson(file, zoned);
  assert.deepEqual(await loadConfig(file), zoned);
  for (const invalid of [{trustedKeys:{release:pub,other:priv}}, {paths:{...paths,status:join(paths.journal,"status")}},
    {paths:{...paths,status:"relative"}}, {source:{...config.source,catalogUrl:"file:///tmp/foo"}},
    {timeZone:"America/Invalid"}, {timeZone:"+05:30"}, {timeZone:null}]) {
    await atomicWriteJson(file,{...config,...invalid});
    await assert.rejects(loadConfig(file));
  }
});
test("concurrent file replacement always leaves a complete JSON document", async t => {
  const file = join(await fixture(t),"state.json");
  const versions = Array.from({length:12},(_,i) => ({i,body:"x".repeat(1000+i)}));
  await Promise.all(versions.map(v => atomicWriteJson(file,v)));
  const observed = JSON.parse(await readFile(file));
  assert.deepEqual(observed,versions[observed.i]);
});
test("publishes one complete request for a nonce and rejects unsupported request fields", async t => {
  const dir = await fixture(t);
  const req = request();
  await enqueueRequest(dir,req);
  await assert.rejects(enqueueRequest(dir,{...req,statusTokenHash:"c".repeat(64)}));
  assert.deepEqual(await readRequest(dir,req.jobId+".json"),req);
  for (const change of [{command:"deadline"}, {actorUserId:"admin"}, {statusTokenHash:"token"}, {jobId:"../foo"},
    {targetVersion:"latest"}, {image:"other"}, {requestedAt:"yesterday"}]) {
    await assert.rejects(enqueueRequest(dir,{...req,...change}));
  }
  const check = {command:"check",jobId:randomUUID(),actorUserId:req.actorUserId,requestedAt:req.requestedAt};
  await enqueueRequest(dir,check);
  assert.deepEqual(await readRequest(dir,check.jobId+".json"),check);
});
test("reader rejects unsafe entries and mismatched request nonces", async t => {
  const root = await fixture(t);
  const dir = join(root,"queue");
  await mkdir(dir);
  const req = request();
  const source = join(root,"private");
  await writeFile(source,JSON.stringify(req));
  await symlink(source,join(dir,req.jobId+".json"));
  await assert.rejects(readRequest(dir,req.jobId+".json"));
  const name = randomUUID()+".json";
  await writeFile(join(dir,name),JSON.stringify(req));
  await assert.rejects(readRequest(dir,name));
  await writeFile(join(dir,name)," ".repeat(16384)+JSON.stringify({...req,jobId:name.slice(0,-5)}));
  await assert.rejects(readRequest(dir,name));
  await assert.rejects(readRequest(dir,"../private"));
});
