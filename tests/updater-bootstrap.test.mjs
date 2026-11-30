import assert from "node:assert/strict";
import { randomUUID, generateKeyPairSync } from "node:crypto";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const modulePath = "../scripts/bootstrap-policy.mjs";
const image = suffix => "ghcr.io/jnanasagara/enderchest@sha256:" + suffix.repeat(64);
const key = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" });
const release = { format: 1, version: "0.1.6", app: image("a"), gateway: image("b"), worker: image("c"),
  source: { catalogUrl: "https://release.example/catalog.json", signatureUrl: "https://release.example/signature.json" },
  trustedKeys: { stable: key }, migrations:[{name:"001_initial_schema.sql",sha256:"a".repeat(64)}] };
test("locally reviewed bootstrap release requires three distinct immutable images and a usable public key", async () => {
  const { validateBootstrapRelease } = await import(modulePath);
  assert.equal(validateBootstrapRelease(release).app, image("a"));
  for (const change of [{ app: "enderchest-app" }, { gateway: image("c") }, { worker: "other@sha256:" + "a".repeat(64) },
    { trustedKeys: {} }, { trustedKeys: { stable: "secret" } }, { version: "latest" }]) {
    assert.throws(() => validateBootstrapRelease({ ...release, ...change }));
  }
});
test("daemon mount and independently saved storage identity must agree before adoption", async t => {
  const { verifyStorageIdentity } = await import(modulePath);
  const root = await mkdtemp(join(tmpdir(), "ender-bootstrap-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const objects = join(root, "objects");
  await assert.rejects(verifyStorageIdentity(objects, "3".repeat(32)));
  await assert.rejects(readFile(join(objects, ".enderchest-storage-id")));
  await mkdir(objects);
  await writeFile(join(objects, ".enderchest-storage-id"), "4".repeat(32));
  await assert.rejects(verifyStorageIdentity(objects, "3".repeat(32)));
  await verifyStorageIdentity(objects, "4".repeat(32));
});
test("local context and Windows daemon source identity stay separate from host path spelling", async () => {
  const { validateEndpoint, sameHostPath } = await import(modulePath);
  validateEndpoint("windows", "npipe:////./pipe/dockerDesktopLinuxEngine", "linux");
  validateEndpoint("linux", "unix:///var/run/docker.sock", "linux");
  for (const args of [["linux","ssh://someone@server","linux"],["windows","tcp://example:2375","linux"],
    ["windows","npipe:////./pipe/docker_engine","windows"]]) assert.throws(() => validateEndpoint(...args));
  assert.equal(sameHostPath("windows", "D:/Family Files/objects", "d:\\Family Files\\objects"), true);
  assert.equal(sameHostPath("windows", "D:/Family Files/objects", "/run/desktop/mnt/host/d/Family Files/objects"), false);
});
test("missing or contradictory gateway mount registration refuses the cutover", async () => {
  const { verifyGatewayMounts, paths } = await import(modulePath);
  const source = (Destination, Source, RW, Type = "bind") => ({ Destination, Source, RW, Type });
  const worker = { Mounts: [source(paths.status, "/s", true),source(paths.journal,"/j",true),source(paths.secret,"/k",false)] };
  const mounts = [source(paths.status,"/s",false), source(paths.secret,"/k",false),
    source(paths.gateway,"/vol/unique",true,"volume")];
  verifyGatewayMounts({ Mounts: mounts }, worker);
  for (const changed of [mounts.slice(1), mounts.slice(0,2), [mounts[0],mounts[2]],
    [mounts[0],mounts[1],source(paths.gateway,"/j",true,"volume")]]) {
    assert.throws(() => verifyGatewayMounts({ Mounts: changed }, worker));
  }
});
test("manual backup restarts the exact validated worker on failure and refuses an occupied one-shot name", async () => {
  const { runManualCoordinator } = await import("../scripts/managed-operations.mjs");
  const id = "1".repeat(64), backup = "2".repeat(64);
  const calls = [];
  const worker = { Id:id, Image:"sha256:"+"a".repeat(64), Config:{}, HostConfig:{}, NetworkSettings:{Networks:{}}, State:{Running:true} };
  let stopped=false;
  const inspect=async name=>name===id ? {...worker,State:{Running:!stopped,Status:stopped?"exited":"running",ExitCode:0}} : null;
  const stopOrWait=async(_method,path,status)=>{
    if(path.endsWith("/stop?t=-1")){calls.push(["stop",id]);stopped=true;return;}
    return {StatusCode:status};
  };
  const client = { container:inspect,
    start: async n => {calls.push(["start",n]);if(n===id)stopped=false;}, create: async () => ({Id:backup}),
    json: async(method,path)=>stopOrWait(method,path,1) };
  await assert.rejects(runManualCoordinator(client, worker, "controller", "linux/amd64"));
  assert.deepEqual(calls,[["stop",id],["start",backup],["start",id]]);
  calls.length = 0;
  client.container = async () => worker;
  await assert.rejects(runManualCoordinator(client,worker,"controller","linux/amd64"));
  assert.equal(calls.length,0);
  client.container=inspect;
  client.json=async(method,path)=>stopOrWait(method,path,0);
  client.logs=async()=>Buffer.from("Verified EnderChest backup 30000000-0000-4000-8000-000000000003\n");
  const output=await runManualCoordinator(client,worker,"controller","linux/amd64");
  assert.match(output.toString(),/Verified EnderChest backup 30000000/);
});

test("store attestation binds the daemon root to its active containerd socket and rejects unmeasured nested staging", async () => {
  const { attestLayout } = await import("../scripts/bootstrap-layout.mjs");
  const info = { Driver:"overlayfs", DriverStatus:[["driver-type","io.containerd.snapshotter.v1"]], DockerRootDir:"/srv/docker" };
  const evidence = { dockerArgv:["/usr/bin/dockerd","--containerd=/run/containerd/containerd.sock","--data-root=/srv/docker"],
    dockerConfig:{}, containerArgv:["/usr/bin/containerd","--config","/etc/containerd/config.toml"],
    containerConfig:{version:2,root:"/store/active",grpc:{address:"/run/containerd/containerd.sock"}},
    dockerSocketOwned:true, containerSocketOwned:true, sameMountNamespace:true, hostOS:"linux", nested:[] };
  const store = attestLayout(info,evidence);
  assert.deepEqual(store.filesystems.map(f=>f.source),["/srv/docker","/store/active"]);
  for (const delta of [{containerSocketOwned:false}, {containerConfig:{...evidence.containerConfig,grpc:{address:"/run/other.sock"}}},
    {containerConfig:{...evidence.containerConfig,imports:["/etc/more.toml"]}}, {nested:["/store/active/io.containerd.content.v1.content/blobs"]}]) {
    assert.throws(()=>attestLayout(info,{...evidence,...delta}));
  }
});
test("managed Compose carries only gateway ingress and preserves the registered storage and selected app", async () => {
  const { managedProject, engineSpec } = await import("../scripts/bootstrap-compose.mjs");
  const id = randomUUID();
  const services = {app:{environment:{PUBLIC_APP_URL:"https://family.test",MAINTENANCE_TOKEN:"secret"},healthcheck:{test:["CMD","true"]}},
    cleanup:{environment:{MAINTENANCE_TOKEN:"secret"}},postgres:{environment:{POSTGRES_DB:"family"}},
    garage:{command:["/garage","server"],environment:{} }};
  const project = await managedProject({installationId:id,project:"family",network:"family-managed",release,
    paths:{private:"/config",storage:"/disk/objects",backups:"/backups",garageConfig:"/install/garage.toml"},
    services, ports:[{host_ip:"127.0.0.1",target:3000,published:"3000",protocol:"tcp"}],
    store:{filesystems:[{source:"/var/lib/docker",target:"/store/0"}]},
    pgVolume:"existing-db",metaVolume:"existing-garage",pgImage:"sha256:"+"a".repeat(64),
    garageImage:"sha256:"+"b".repeat(64),backupConfig:[],publicLinkSecret:"abc"});
  for (const role of ["app","cleanup","postgres","garage","worker"]) assert.equal(project.services[role].ports,undefined);
  assert.equal(project.services.app.image,image("a"));
  assert.equal(project.services.app.build,undefined);
  assert.equal(project.services.app.environment.PUBLIC_APP_URL,"https://family.test");
  assert.equal(project.services.cleanup.environment.ENDER_CLEANUP_ORIGIN,"http://gateway:3000");
  assert.equal(project.services.gateway.ports[0].target,3000);
  const pg = engineSpec(project,"postgres");
  assert.equal(pg.HostConfig.Mounts[0].Source,"existing-db");
  const app = engineSpec(project,"app");
  assert.equal(app.HostConfig.Mounts[0].Source,"/disk/objects");
  assert.equal(app.HostConfig.Mounts[0].BindOptions.CreateMountpoint,false);
  assert.equal(app.Labels["com.docker.compose.project"],"family");
});

test("adoption persists each boundary, resumes after backup failure and never starts the app before a verified backup", async () => {
  const { adoptInstallation } = await import("../scripts/bootstrap-updater.mjs");
  let saved, fail = true;
  const events = [];
  const plan = { stage:"prepared", originals:{app:{id:"old-app"}}, ids:{} };
  const runtime = {
    save:async p=>{saved=structuredClone(p); events.push("save:"+p.stage);},
    assertOriginals:async()=>events.push("identity"),
    stopOriginals:async()=>events.push("stop"),
    infrastructure:async()=>events.push("infra"),
    backup:async()=>{events.push("backup");if(fail) throw Error("disk full");},
    verifyBackup:async()=>events.push("verify-backup"),
    register:async()=>events.push("register"),
    activate:async()=>events.push("activate"),
    verifyActive:async()=>events.push("verify")
  };
  await assert.rejects(adoptInstallation(plan,runtime),/disk full/);
  assert.equal(saved.stage,"infrastructure");
  assert.ok(!events.includes("activate"));
  fail=false; events.length=0;
  await adoptInstallation(saved,runtime);
  assert.equal(saved.stage,"active");
  assert.ok(events.indexOf("backup") < events.indexOf("register"));
  assert.equal(events.filter(e=>e==="verify-backup").length,2);
  assert.ok(events.indexOf("verify-backup") < events.indexOf("activate"));
  assert.ok(!events.includes("stop"));
  events.length=0;
  await adoptInstallation(saved,runtime);
  assert.deepEqual(events,["identity","verify"]);
});

test("bootstrap rejects changed context, release or unknown adoption stages on rerun", async () => {
  const { assertBootstrapResume } = await import("../scripts/bootstrap-updater.mjs");
  const plan = {format:1,stage:"infrastructure",dockerId:"engine",context:"default",release};
  assertBootstrapResume(plan,{dockerId:"engine",context:"default",release});
  for (const delta of [{dockerId:"other"},{context:"remote"},{release:{...release,app:image("d")}}]) {
    assert.throws(()=>assertBootstrapResume(plan,{dockerId:"engine",context:"default",release,...delta}));
  }
  assert.throws(()=>assertBootstrapResume({...plan,stage:"other"},{dockerId:"engine",context:"default",release}));
});

test("reviewed local layout input binds raw configuration and provenance to the selected Engine", async () => {
  const { readLayoutEvidence } = await import("../scripts/bootstrap-layout.mjs");
  const { createHash } = await import("node:crypto");
  const raw = text => ({text,sha256:createHash("sha256").update(text).digest("hex")});
  const info={ID:"engine",Driver:"overlay2",DriverStatus:[],DockerRootDir:"/srv/docker"};
  const input={format:1,dockerId:"engine",hostOS:"linux",dockerArgv:raw('/usr/bin/dockerd\u0000--data-root=/srv/docker\u0000'),
    dockerConfig:raw('{"data-root":"/srv/docker"}'),dockerSocketOwned:true,
    mounts:[{device:"8:1",root:"/",target:"/"}],nested:[]};
  assert.equal((await readLayoutEvidence(input,info,"linux")).store.backend,"classic");
  await assert.rejects(readLayoutEvidence({...input,dockerId:"other"},info,"linux"));
  await assert.rejects(readLayoutEvidence({...input,dockerConfig:raw('{}'),dockerArgv:{...input.dockerArgv,text:"changed"}},info,"linux"));
  await assert.rejects(readLayoutEvidence({...input,hostOS:"windows"},info,"windows"));
});

test("managed operations refuse incomplete adoption and active jobs before starting or publishing selected services", async () => {
  const { runManagedOperation } = await import("../scripts/managed-operations.mjs");
  const calls=[];
  const plan={stage:"registered"};
  await assert.rejects(runManagedOperation("start",plan,{},{stop:async()=>calls.push("stop")}),/incomplete/);
  assert.deepEqual(calls,[]);
});

test("Caddy sends app traffic to configurable gateway backend and rejects Garage signed writes", async () => {
  const text=await readFile(new URL("../docker/Caddyfile",import.meta.url),"utf8");
  assert.match(text,/reverse_proxy \{\$ENDER_BACKEND:app:3000\}/);
  assert.match(text,/method GET HEAD OPTIONS/);
  assert.match(text,/respond 405/);
});

test("bootstrap release binds an ordered migration inventory and forbids a missing target inventory", async () => {
  const {validateBootstrapRelease}=await import(modulePath);
  assert.throws(()=>validateBootstrapRelease({...release,migrations:undefined}),/inventory/i);
  assert.throws(()=>validateBootstrapRelease({...release,migrations:[{name:"../bad.sql",sha256:"a".repeat(64)}]}),/inventory/i);
});

test("recovery selection is returned only after full completion verification", async t => {
  const { verifiedRecoverySelection }=await import("../scripts/bootstrap-helper.mjs");
  const root=await mkdtemp(join(tmpdir(),"ender-bootstrap-recovery-"));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const jobId=randomUUID(),installationId=randomUUID();
  await mkdir(join(root,jobId));
  await writeFile(join(root,jobId,"completion.json"),JSON.stringify({selection:{image:image("a"),version:"0.1.5"}}));
  await assert.rejects(verifiedRecoverySelection(root,jobId,installationId));
  await assert.rejects(verifiedRecoverySelection(root,"../escape",installationId));
});


test("Desktop VM layout requires the same effective config and mount evidence in addition to explicit local verification", async () => {
  const {readLayoutEvidence}=await import("../scripts/bootstrap-layout.mjs");
  const {createHash}=await import("node:crypto");
  const raw=text=>({text,sha256:createHash("sha256").update(text).digest("hex")});
  const info={ID:"desktop-engine",DockerRootDir:"/var/lib/docker",Driver:"overlayfs",DriverStatus:[["driver-type","io.containerd.snapshotter.v1"]]};
  const input={format:1,dockerId:info.ID,hostOS:"windows",desktopVmVerified:true,dockerSocketOwned:true,
    dockerArgv:raw("/usr/bin/dockerd\0--containerd=/run/containerd/containerd.sock\0"),dockerConfig:raw("{}"),
    containerArgv:raw("/usr/bin/containerd\0--config=/etc/containerd/config.toml\0"),
    containerConfig:raw('version = 2\nroot = "/var/lib/containerd"\n[grpc]\naddress = "/run/containerd/containerd.sock"'),
    sameMountNamespace:true,containerSocketOwned:true,mounts:[{device:"8:1",root:"/",target:"/"}]};
  assert.equal((await readLayoutEvidence(input,info,"windows")).store.attestation,"desktop-verified");
  await assert.rejects(readLayoutEvidence({...input,desktopVmVerified:false},info,"windows"));
  await assert.rejects(readLayoutEvidence({...input,containerSocketOwned:false},info,"windows"));
});

test("isolated Docker gateway state survives restart and Caddy blocks every Garage write", {skip:process.env.ENDER_TEST_DOCKER!=="1",timeout:300000}, async t => {
  const {execFileSync}=await import("node:child_process");
  const run=args=>execFileSync("docker",args,{encoding:"utf8",stdio:["ignore","pipe","pipe"],timeout:240000}).trim();
  const tag="ender-bootstrap-fixture-"+randomUUID(),label="io.enderchest.test="+tag;
  const ids=[],volumes=[],network=tag+"-net",state=tag+"-state";
  const imageName=tag+":gateway";
  t.after(()=>{
    for(const id of ids.reverse()) {
      try {if(run(["inspect","--format",'{{index .Config.Labels "io.enderchest.test"}}',id])===tag){run(["stop","-t","5",id]);run(["rm",id]);}}catch{}
    }
    for(const name of volumes) {try {if(run(["volume","inspect","--format",'{{index .Labels "io.enderchest.test"}}',name])===tag)run(["volume","rm",name]);}catch{}}
    try {run(["network","rm",network]);}catch{}
    try {run(["image","rm",imageName]);}catch{}
  });
  run(["build","-q","-f","docker/updater-gateway.Dockerfile","-t",imageName,"."]);
  run(["volume","create","--label",label,state]);volumes.push(state);
  // Fresh-volume content/ownership comes from the reviewed gateway image's
  // empty UID1000 state directory; the initializer still runs as UID1000.
  const init=["run","--rm","--user","1000:1000","--network","none","--label",label,"--mount",`type=volume,source=${state},target=/var/lib/enderchest/gateway`,
    "-e","ENDER_UPDATE_GATEWAY_STATE_ROOT=/var/lib/enderchest/gateway",imageName,"node","updater/gateway.mjs","--initialize-state"];
  run(init);assert.throws(()=>run(init));
  const verify=["run","--rm","--user","1000:1000","--network","none","--mount",`type=volume,source=${state},target=/var/lib/enderchest/gateway,readonly`,
    imageName,"node","-e","const fs=require('node:fs');const s=JSON.parse(fs.readFileSync('/var/lib/enderchest/gateway/pending-upstream.json'));if(s.pending!==false)process.exit(1);console.log('preserved')"];
  assert.equal(run(verify),"preserved");assert.equal(run(verify),"preserved");
  run(["network","create","--label",label,network]);
  const backend=run(["run","-d","--name",tag+"-backend","--label",label,"--network",network,"--network-alias","garage","--network-alias","gateway",imageName,
    "node","-e","const http=require('node:http');for(const p of [3000,3900])http.createServer((q,r)=>r.end('fixture')).listen(p,'0.0.0.0')"]);ids.push(backend);
  const proxy=run(["run","-d","--name",tag+"-proxy","--label",label,"--network",network,"-p","127.0.0.1::8080","-p","127.0.0.1::8081",
    "-e","DOMAIN=http://:8080","-e","S3_PUBLIC_DOMAIN=http://:8081","-e","ENDER_BACKEND=gateway:3000",
    "--mount",`type=bind,source=${join(process.cwd(),"docker/Caddyfile")},target=/etc/caddy/Caddyfile,readonly`,"caddy:2-alpine"]);ids.push(proxy);
  const port=JSON.parse(run(["inspect","--format","{{json .NetworkSettings.Ports}}",proxy]))["8081/tcp"][0].HostPort;
  const origin="http://127.0.0.1:"+port;
  let ready=false;
  for(let i=0;i<80;i++){try{if((await fetch(origin)).ok){ready=true;break;}}catch{}await new Promise(r=>setTimeout(r,100));}
  assert.ok(ready,"Disposable Caddy fixture did not become ready");
  for(const method of ["GET","HEAD","OPTIONS"]) assert.equal((await fetch(origin,{method})).status,200);
  for(const method of ["PUT","POST","PATCH","DELETE"]) assert.equal((await fetch(origin+"/bucket/key?X-Amz-Signature=signed-old-write",{method,body:"fixture"})).status,405);
});

test("graceful stop sends Docker t=-1 and requires the exact container to be cleanly stopped", async t => {
  const {stopGracefully}=await import("../scripts/bootstrap-container.mjs");
  const {DockerClient}=await import("../updater/docker.mjs");
  const {createServer}=await import("node:http");
  const {once}=await import("node:events");
  const id="3".repeat(64),requests=[];
  let running=true;
  const server=createServer((req,res)=>{
    requests.push(req.method+" "+req.url);
    if(req.url.endsWith("/json")) {res.setHeader("content-type","application/json");res.end(JSON.stringify({Id:id,State:{Running:running,Status:running?"running":"exited",ExitCode:0,OOMKilled:false}}));}
    else {running=false;res.statusCode=204;res.end();}
  });
  server.listen(0,"127.0.0.1");await once(server,"listening");
  t.after(()=>{server.closeAllConnections();server.close();});
  const docker=new DockerClient({host:"127.0.0.1",port:server.address().port});
  const stopped=await stopGracefully(docker,id);
  assert.equal(stopped.State.Running,false);
  assert.deepEqual(requests,[`GET /v1.48/containers/${id}/json`,`POST /v1.48/containers/${id}/stop?t=-1`,`GET /v1.48/containers/${id}/json`]);
});

test("bounded graceful-stop timeout leaves adoption prepared without infrastructure or backup", async t => {
  const {stopGracefully}=await import("../scripts/bootstrap-container.mjs");
  const {adoptInstallation}=await import("../scripts/bootstrap-updater.mjs");
  const {DockerClient}=await import("../updater/docker.mjs");
  const {createServer}=await import("node:http");
  const {once}=await import("node:events");
  const id="4".repeat(64),requests=[];
  const server=createServer((req,res)=>{
    requests.push(req.method+" "+req.url);
    if(req.url.endsWith("/json")) {res.setHeader("content-type","application/json");res.end(JSON.stringify({Id:id,State:{Running:true,Status:"running",ExitCode:0,OOMKilled:false}}));}
    // An unfinished stop has no response. Docker's t=-1 must never escalate.
  });
  server.listen(0,"127.0.0.1");await once(server,"listening");
  t.after(()=>{server.closeAllConnections();server.close();});
  const docker=new DockerClient({host:"127.0.0.1",port:server.address().port});
  const plan={stage:"prepared"},advanced=[];
  await assert.rejects(adoptInstallation(plan,{
    assertOriginals:async()=>{},stopOriginals:()=>stopGracefully(docker,id,{timeout:40}),
    infrastructure:async()=>advanced.push("infrastructure"),backup:async()=>advanced.push("backup"),save:async()=>advanced.push("save")
  }),/manual|unproven/i);
  assert.equal(plan.stage,"prepared");assert.deepEqual(advanced,[]);
  assert.deepEqual(requests,[`GET /v1.48/containers/${id}/json`,`POST /v1.48/containers/${id}/stop?t=-1`]);
  assert.equal((await docker.container(id)).State.Running,true);
});

test("manual coordinator never starts when worker stop is unproven and still restarts the exact worker", async () => {
  const {runManualCoordinator}=await import("../scripts/managed-operations.mjs");
  const id="5".repeat(64),calls=[];
  const worker={Id:id,Image:"sha256:"+"a".repeat(64),Config:{},HostConfig:{},NetworkSettings:{Networks:{}},State:{Running:true,Status:"running",ExitCode:0}};
  const docker={container:async name=>name===id?worker:null,
    json:async(_method,path)=>{calls.push(path);return undefined;},
    stop:async()=>calls.push("finite-stop"),create:async()=>{calls.push("create");return{Id:"6".repeat(64)};},
    start:async name=>calls.push("start:"+name)};
  await assert.rejects(runManualCoordinator(docker,worker,"controller","linux/amd64"),/manual|unproven/i);
  assert.deepEqual(calls,[`/containers/${id}/stop?t=-1`,"start:"+id]);
});
