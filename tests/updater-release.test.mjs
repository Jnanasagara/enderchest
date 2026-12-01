import assert from "node:assert/strict";
import { generateKeyPairSync, sign, verify, createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile, mkdir, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { verifyCatalog } from "../updater/releases.mjs";
const keys = generateKeyPairSync("ed25519");
const trustedKeys = { stable: keys.publicKey.export({ format: "pem", type: "spki" }) };
const privateKey = keys.privateKey.export({ format: "pem", type: "pkcs8" });
const envelope = payload => ({ keyId: "stable", signature: sign(null, payload, keys.privateKey).toString("base64") });
const now = "2026-11-30T10:00:00Z";
const image = n => "ghcr.io/jnanasagara/enderchest@sha256:" + n.repeat(64);
async function input() {
  const { migrationInventory } = await import("../scripts/apply-migrations.mjs");
  return { version: JSON.parse(await readFile("package.json")).version, publishedAt: now,
    app: image("a"), worker: image("b"), gateway: image("c"), minUpdaterVersion: "1.0.0",
    upgradeFrom: { min: "0.1.5", maxExclusive: JSON.parse(await readFile("package.json")).version },
    migrations: await migrationInventory(), notes: "Prepared release.", trustedKeys,
    source: { catalogUrl: "https://example.com/stable/catalog.json", signatureUrl: "https://example.com/stable/catalog.sig.json" } };
}
const priorPayload = Buffer.from(JSON.stringify({ format: 1, channel: "stable", releases: [] }));
async function build(overrides = {}) {
  const { buildUpdateCatalog } = await import("../scripts/build-update-catalog.mjs");
  return buildUpdateCatalog({ input: await input(), priorPayload, priorSignature: envelope(priorPayload), trustedKeys, now, ...overrides });
}
test("release tooling emits a strict complete catalog and Task6 bootstrap with ordered SQL inventory", async () => {
  const result = await build();
  const catalog = verifyCatalog(result.payload, envelope(result.payload), trustedKeys, { now });
  assert.equal(catalog.releases[0].image, image("a"));
  assert.equal(result.bootstrap.app, image("a"));
  assert.equal(result.workerPin, image("b") + "\n");
  assert.deepEqual(result.bootstrap.migrations, (await input()).migrations);
  assert.ok(result.bootstrap.migrations.length >= 5);
});
test("release tooling fails closed on missing inputs, unverified history, digest and upgrade-path errors", async () => {
  await assert.rejects(build({ priorPayload: undefined }), /history/i);
  await assert.rejects(build({ priorSignature: { keyId: "stable", signature: "A".repeat(88) } }), /signature/i);
  for (const patch of [{ app: "latest" }, { worker: image("a") }, { source: undefined }, { upgradeFrom: undefined }, { migrations: [] }, { publishedAt: undefined }]) {
    await assert.rejects(build({ input: { ...await input(), ...patch } }));
  }
});
test("complete prior history is immutable, retained byte-values and rejects version replacement", async () => {
  const original = await build();
  const prior = JSON.parse(original.payload);
  prior.releases[0].version = "0.1.9";
  prior.releases[0].upgradeFrom.maxExclusive = "0.1.9";
  const retainedPayload = Buffer.from(JSON.stringify(prior));
  const next = { ...await input(), upgradeFrom: { min: "0.1.9", maxExclusive: "0.2.0" } };
  const history = { priorPayload: retainedPayload, priorSignature: envelope(retainedPayload) };
  const result = await build({ input: next, ...history });
  assert.deepEqual(JSON.parse(result.payload).releases[0], prior.releases[0]);
  await assert.rejects(build({ priorPayload: original.payload, priorSignature: envelope(original.payload) }), /version|immutable/i);
  await assert.rejects(build({ input: { ...next, upgradeFrom: { min: "0.2.0", maxExclusive: "0.2.1" } }, ...history }), /upgrade/i);
  prior.releases[0].migrations[0].sha256 = "d".repeat(64);
  const changed = Buffer.from(JSON.stringify(prior));
  await assert.rejects(build({ input: next, priorPayload: changed, priorSignature: envelope(changed) }), /signed SQL/i);
});

test("signing authenticates exact bytes with a trusted Ed25519 key and refuses missing or mismatched secrets", async () => {
  const { signUpdateArtifact } = await import("../scripts/sign-update-catalog.mjs");
  const { payload } = await build();
  const signature = signUpdateArtifact(payload, { keyId: "stable", privateKey, trustedKeys, now });
  verifyCatalog(payload, signature, trustedKeys, { now });
  assert.throws(() => verifyCatalog(Buffer.concat([payload, Buffer.from("\n")]), signature, trustedKeys, { now }), /signature/i);
  for (const key of [undefined, generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" })]) {
    assert.throws(() => signUpdateArtifact(payload, { keyId: "stable", privateKey: key, trustedKeys, now }), /key/i);
  }
  const sums = Buffer.from(createHash("sha256").update("artifact").digest("hex") + "  EnderChest-0.2.0.zip\n");
  const proof = signUpdateArtifact(sums, { keyId: "stable", privateKey, trustedKeys, kind: "assets", now });
  assert.equal(verify(null, sums, keys.publicKey, Buffer.from(proof.signature, "base64")), true);
});
test("source packages contain updater and launchers but exclude secrets and runtime state without replacing published assets", async t => {
  const output = await mkdtemp(join(tmpdir(), "ec-release-test-"));
  const privateFixture = join("docker", "release-exclusion-fixture");
  await mkdir(privateFixture);
  t.after(async () => { await rm(output, { recursive: true, force: true }); await rm(privateFixture, { recursive: true, force: true }); });
  for (const name of ["private.pem", ".env", "runtime.env", "controller.json", "gateway-secret", "journal", "status", "requests", "objects", "backups", ".managed", ".bootstrap-layout.json"]) {
    await writeFile(join(privateFixture, name), "PRIVATE-FIXTURE");
  }
  await writeFile(join(output, "outside-secret.txt"), "OUTSIDE-SECRET");
  await symlink(join(output, "outside-secret.txt"), join(privateFixture, "ordinary-link"));
  const reviewed = await build();
  const assets = join(output, "bootstrap"); await mkdir(assets);
  await writeFile(join(assets, "bootstrap-release.json"), JSON.stringify(reviewed.bootstrap));
  await writeFile(join(assets, "bootstrap-worker-image"), reviewed.workerPin);
  const historical = await readFile("site/downloads/SHA256SUMS.txt");
  const run = spawnSync(process.execPath, ["scripts/build-release.mjs", "--output", output, "--bootstrap-assets", assets], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  const version = JSON.parse(await readFile("package.json")).version;
  const listing = spawnSync("tar", ["-tzf", join(output, `EnderChest-${version}.tar.gz`)], { encoding: "utf8" });
  assert.match(listing.stdout, /updater\/controller.mjs/);
  assert.match(listing.stdout, /scripts\/enable-updates.ps1/);
  assert.match(listing.stdout, /updater\/browser-status.mjs/);
  const packaged = spawnSync("tar", ["-xOzf", join(output, `EnderChest-${version}.tar.gz`), `EnderChest-${version}/docker/bootstrap-release.json`], { encoding: "utf8" });
  assert.deepEqual(JSON.parse(packaged.stdout), reviewed.bootstrap);
  const pin = spawnSync("tar", ["-xOzf", join(output, `EnderChest-${version}.tar.gz`), `EnderChest-${version}/docker/bootstrap-worker-image`], { encoding: "utf8" });
  assert.equal(pin.stdout, reviewed.workerPin);
  assert.doesNotMatch(listing.stdout, /release-exclusion-fixture\/(?:ordinary-link|private.pem|\.env|runtime.env|controller.json|gateway-secret|journal|status|requests|objects|backups|\.managed|\.bootstrap-layout.json)/);
  assert.deepEqual(await readFile("site/downloads/SHA256SUMS.txt"), historical);
});
test("published artifacts must be anonymously retrievable with matching signed checksums and bootstrap pins before promotion", async t => {
  const { verifyReleaseArtifacts } = await import("../scripts/verify-update-release.mjs");
  const { signUpdateArtifact } = await import("../scripts/sign-update-catalog.mjs");
  const result = await build();
  const files = {
    "catalog.json": result.payload,
    "catalog.sig.json": Buffer.from(JSON.stringify(envelope(result.payload))),
    "bootstrap-release.json": Buffer.from(JSON.stringify(result.bootstrap)),
    "bootstrap-worker-image": Buffer.from(result.workerPin),
    "EnderChest-0.2.0.zip": Buffer.from("zip fixture"),
    "EnderChest-0.2.0.tar.gz": Buffer.from("tar fixture"),
  };
  const sums = Buffer.from(Object.entries(files).map(([name, data]) => createHash("sha256").update(data).digest("hex") + "  " + name).join("\n") + "\n");
  files["SHA256SUMS.txt"] = sums;
  files["SHA256SUMS.sig.json"] = Buffer.from(JSON.stringify(signUpdateArtifact(sums, { keyId: "stable", privateKey, trustedKeys, kind: "assets" })));
  const seen = [];
  const fetcher = async (url, options) => {
    seen.push(options);
    const name = url.split("/").at(-1);
    return new Response(files[name] ?? "missing", { status: files[name] ? 200 : 404 });
  };
  const options = { baseUrl: "https://example.com/releases/v0.2.0/", trustedKeys, now, fetcher };
  await verifyReleaseArtifacts(options);
  assert.ok(seen.every(o => o.redirect === "follow" && !o.headers?.authorization));
  files["EnderChest-0.2.0.zip"] = Buffer.from("substituted");
  await assert.rejects(verifyReleaseArtifacts(options), /checksum/i);
  delete files["bootstrap-worker-image"];
  await assert.rejects(verifyReleaseArtifacts(options), /retriev/i);
  t.diagnostic("Only disposable in-memory HTTP responses; no publication performed");
});

async function candidateFixture() {
  const result = await build();
  const version = result.bootstrap.version, sourceSha = "a".repeat(40), parent = "b".repeat(40);
  const files = {"catalog.json":result.payload,"catalog.sig.json":Buffer.from(JSON.stringify(envelope(result.payload))),
    "bootstrap-release.json":Buffer.from(JSON.stringify(result.bootstrap)),"bootstrap-worker-image":Buffer.from(result.workerPin),
    [`EnderChest-${version}.zip`]:Buffer.from("candidate zip"),[`EnderChest-${version}.tar.gz`]:Buffer.from("candidate tar")};
  const sums=Buffer.from(Object.entries(files).map(([name,data])=>createHash("sha256").update(data).digest("hex")+"  "+name).join("\n")+"\n");
  files["SHA256SUMS.txt"]=sums;
  files["SHA256SUMS.sig.json"]=Buffer.from(JSON.stringify(envelope(sums)));
  const calls=[], images=[];
  let feedParent=parent;
  const api=async (path,input,method="GET")=>{
    calls.push({path,input,method});
    if(path===`releases/tags/v${version}`) return {draft:false,prerelease:true,tag_name:`v${version}`,target_commitish:sourceSha};
    if(path===`git/ref/tags/v${version}`) return {object:{type:"commit",sha:sourceSha}};
    if(path==="git/ref/heads/updates-stable") return {object:{sha:feedParent}};
    if(path.startsWith("contents/")) return {encoding:"base64",content:(path.includes("catalog.sig.json")?Buffer.from(JSON.stringify(envelope(priorPayload))):priorPayload).toString("base64")};
    if(path===`git/commits/${parent}`) return {tree:{sha:"c".repeat(40)}};
    if(path==="git/refs/heads/updates-stable") {
      assert.equal(input.force,false); if(feedParent!==parent) throw Error("Non-fast-forward race"); return {};
    }
    if(method==="POST") return {sha:"d".repeat(40)};
    throw Error("Unexpected API "+path);
  };
  const options={version,sourceSha,operation:"prepare",trustedKeys,now,historyPayload:priorPayload,
    historySignature:envelope(priorPayload),historySha256:createHash("sha256").update(priorPayload).digest("hex"),
    testedManifestSha:createHash("sha256").update(sums).digest("hex"),api,
    fetcher:async url=>new Response(files[url.split("/").at(-1)]??"missing",{status:files[url.split("/").at(-1)]?200:404}),
    verifyImages:async (bootstrap,sha)=>{assert.deepEqual(bootstrap,result.bootstrap);assert.equal(sha,sourceSha);images.push(bootstrap);}};
  return {options,calls,files,result,images,race:()=>{feedParent="e".repeat(40);}};
}
test("prepare validates a public prerelease candidate without feed mutation; promote reuses exact signed bytes", async () => {
  const {processPublishedCandidate}=await import("../scripts/promote-update-release.mjs");
  const f=await candidateFixture();
  const prepared=await processPublishedCandidate({...f.options,testedManifestSha:undefined});
  assert.equal(prepared.manifestSha256,f.options.testedManifestSha);
  assert.equal(f.calls.filter(c=>c.method!=="GET").length,0);
  await processPublishedCandidate({...f.options,operation:"promote"});
  const blobs=f.calls.filter(c=>c.path==="git/blobs").map(c=>Buffer.from(c.input.content,"base64"));
  assert.deepEqual(blobs,[f.files["catalog.json"],f.files["catalog.sig.json"]]);
  const commit=f.calls.find(c=>c.path==="git/commits"&&c.method==="POST");
  assert.deepEqual(commit.input.parents,["b".repeat(40)]);
  assert.equal(f.calls.filter(c=>c.method==="PATCH").length,1);
  assert.equal(f.images.length,2);
});
test("candidate promotion refuses absent or mismatched evidence, tamper, different version/ref, stale history and feed races", async () => {
  const {processPublishedCandidate}=await import("../scripts/promote-update-release.mjs");
  for(const patch of [{testedManifestSha:undefined},{testedManifestSha:"0".repeat(64)}, {version:"0.2.1"}, {sourceSha:"f".repeat(40)}, {historySha256:"0".repeat(64)}]) {
    const f=await candidateFixture();
    await assert.rejects(processPublishedCandidate({...f.options,operation:"promote",...patch}));
    assert.equal(f.calls.filter(c=>c.method!=="GET").length,0);
  }
  const tampered=await candidateFixture();tampered.files["EnderChest-0.2.0.zip"]=Buffer.from("tampered");
  await assert.rejects(processPublishedCandidate({...tampered.options,operation:"promote"}),/checksum/i);
  const stale=await candidateFixture(), candidateApi=stale.options.api;
  const stalePayload=Buffer.concat([priorPayload,Buffer.from("\n")]);
  stale.options.api=async(path,...args)=>path.startsWith("contents/")?{encoding:"base64",content:(path.includes("catalog.sig.json")?Buffer.from(JSON.stringify(envelope(stalePayload))):stalePayload).toString("base64")}:candidateApi(path,...args);
  await assert.rejects(processPublishedCandidate({...stale.options,operation:"promote"}),/feed|history/i);
  const raced=await candidateFixture();
  await assert.rejects(processPublishedCandidate({...raced.options,operation:"promote",verifyImages:async()=>raced.race()}),/race/i);
});
test("workflow separates immutable candidate publication from promotion without build, signing or upload in promotion", async () => {
  const workflow=await readFile(".github/workflows/release.yml","utf8");
  assert.match(workflow,/options: \[prepare, promote\]/);
  assert.match(workflow,/--prerelease/);
  assert.match(workflow,/org.opencontainers.image.revision=\$GITHUB_SHA/);
  assert.match(workflow,/TESTED_MANIFEST_SHA256:/);
  assert.match(workflow,/CANDIDATE_SOURCE_SHA:/);
  const steps=workflow.split(/\n      - /);
  for(const step of steps.filter(s=>/docker\/(?:setup-buildx|login)|--push|npm ci|sign-update-catalog|build-update-catalog|build-release|gh release create/.test(s))) {
    assert.match(step,/if: inputs.operation == 'prepare'/);
  }
  assert.match(workflow,/node scripts\/promote-update-release.mjs/);
});
test("public image revalidation checks exact digest version, source revision and SQL without rebuilding", async () => {
  const {verifyPublicImages}=await import("../scripts/promote-update-release.mjs");
  const {bootstrap}=await build(), sha="a".repeat(40), calls=[];
  let patch={};
  const run=args=>{
    calls.push(args);
    if(args[0]==="pull") return "pulled";
    if(args[0]==="image") return JSON.stringify([{Os:"linux",Architecture:"amd64",RepoDigests:[args[2]],
      Config:{Labels:{"org.opencontainers.image.version":bootstrap.version,"org.opencontainers.image.revision":sha,...patch}}}]);
    return args.at(-1)==="inventory"?JSON.stringify(bootstrap.migrations):bootstrap.version;
  };
  verifyPublicImages(bootstrap,sha,run);
  assert.deepEqual(calls.filter(c=>c[0]==="pull").map(c=>c.at(-1)),[bootstrap.app,bootstrap.worker,bootstrap.gateway]);
  assert.ok(calls.every(c=>!c.includes("build")&&!c.includes("push")));
  patch={"org.opencontainers.image.revision":"f".repeat(40)};
  assert.throws(()=>verifyPublicImages(bootstrap,sha,run),/revision/);
});
test("prepare refuses existing candidate tags/releases and public lookup failures before any build", async () => {
  const {assertUnpublishedVersion}=await import("../scripts/promote-update-release.mjs");
  const urls=[];
  await assertUnpublishedVersion("0.2.0",{fetcher:async url=>{urls.push(url);return new Response("",{status:404});}});
  assert.equal(urls.length,2);
  for(const status of [200,401,403,500]) {
    await assert.rejects(assertUnpublishedVersion("0.2.0",{fetcher:async()=>new Response("",{status})}),/existing|lookup/i);
  }
});
