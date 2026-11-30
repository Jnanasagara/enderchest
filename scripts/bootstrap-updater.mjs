import { randomBytes } from "node:crypto";
import { chmod, chown, mkdir, readFile, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { DockerClient, CONTAINER_ID } from "../updater/docker.mjs";
import { lockJournal } from "../updater/controller.mjs";
import { atomicWriteJson, readJson, validateConfig } from "../updater/state.mjs";
import { INSTALLATION_LABEL, ROLES, assertRegistered, containerFingerprint, requireMount, validateRegistration } from "../updater/engine-registration.mjs";
import { paths, controllerPaths, validateBootstrapRelease, validateEndpoint, verifyGatewayMounts } from "./bootstrap-policy.mjs";
import { inspectLegacy, managedRoot, assertPlainVolume } from "./bootstrap-inspect.mjs";
import { apiMount, bind, engineSpec, managedProject } from "./bootstrap-compose.mjs";
import { runIsolated, stopGracefully, waitHealthy } from "./bootstrap-container.mjs";

const stages = ["prepared","stopped","infrastructure","backed-up","registered","active"];
export function assertBootstrapResume(plan, input) {
  if (plan?.format!==1 || !stages.includes(plan.stage) || plan.dockerId!==input.dockerId || plan.context!==input.context
    || !isDeepStrictEqual(plan.release,input.release)) throw new Error("Saved adoption identity or reviewed release changed; use local recovery instructions");
}
export async function adoptInstallation(plan, runtime) {
  if (!stages.includes(plan.stage)) throw new Error("Unknown adoption stage");
  await runtime.assertOriginals();
  if (plan.stage==="active") return runtime.verifyActive();
  for (const [from,to,step] of [["prepared","stopped","stopOriginals"],["stopped","infrastructure","infrastructure"],
    ["infrastructure","backed-up","backup"],["backed-up","registered","register"],["registered","active","activate"]]) {
    if (plan.stage!==from) continue;
    if (["backed-up","registered"].includes(from)) await runtime.verifyBackup();
    await runtime[step]();
    plan.stage=to;
    await runtime.save(plan);
  }
}

function runtimeFor(docker,plan) {
  const save = () => atomicWriteJson(join(managedRoot,"intent.json"),plan);
  const labels = {[INSTALLATION_LABEL]:plan.installationId,"com.docker.compose.project":plan.project};
  const current = async role => {
    const c = await docker.container(plan.originals[role].id);
    if (!c || c.Image!==plan.originals[role].image || containerFingerprint(c)!==plan.originals[role].fingerprint) {
      throw new Error("Original installation container identity changed; adoption is held for recovery");
    }
    return c;
  };
  const assertStopped = async () => {
    for (const role of Object.keys(plan.originals)) {
      const c=await current(role);
      if (c.State.Running || c.State.Status!=="exited" || c.State.ExitCode===137 || c.State.OOMKilled) throw new Error("Original writer did not stop cleanly; manual recovery required");
    }
    const n=await docker.network(plan.sourceNetwork);
    if (Object.keys(n.Containers ?? {}).length) throw new Error("Original bridge still has writers");
  };
  const create = async role => {
    const spec=engineSpec(plan.managed,role), name=plan.managed.services[role].container_name;
    let c=await docker.container(name);
    if (!c) {
      const {Id}=await docker.create(name,spec,plan.platform);
      if (!CONTAINER_ID.test(Id)) throw new Error("Managed service identity unavailable");
      c=await docker.container(Id);
      plan.ids[role]=Id;
      plan.fingerprints[role]=containerFingerprint(c,{networkIds:{[plan.network]:plan.networkId}});
      await save();
    } else if (!plan.ids[role]) {
      // A crash between Engine create and persisting its ID is deliberately held.
      // Never adopt a merely same-named container or recreate it automatically.
      throw new Error("Unrecorded managed container exists; inspect the preserved adoption record for manual recovery");
    }
    if (c.Id!==plan.ids[role] || c.Config.Image!==spec.Image
      || containerFingerprint(c,{networkIds:{[plan.network]:plan.networkId}})!==plan.fingerprints[role]) throw new Error("Managed service changed during adoption");
    return c;
  };
  const checkData = async () => {
    for (const role of ["postgres","garage"]) {
      const c=await current(role);
      for (const mount of c.Mounts.filter(m=>m.Type==="volume")) await assertPlainVolume(docker,mount);
    }
    await runIsolated(docker,plan,{cmd:["scripts/bootstrap-helper.mjs","probe"],env:["ENDER_PROBE="+JSON.stringify(plan)],
      mounts:[apiMount(bind(plan.paths.storage,paths.storage)),...plan.store.filesystems.map(f=>apiMount(bind(f.source,f.target)))]});
  };
  return {
    save,
    async assertOriginals() {
      if ((await docker.info()).ID!==plan.dockerId) throw new Error("Selected Docker Engine changed");
      for (const role of Object.keys(plan.originals)) await current(role);
      if (plan.stage!=="prepared") await assertStopped();
    },
    async stopOriginals() {
      // Original policies and runtime evidence were saved before this first stop.
      // Docker unless-stopped preserves the explicit stop across daemon restarts.
      for (const role of ["cleanup","caddy","app","garage","postgres"]) {
        if (!plan.originals[role]) continue;
        const c=await current(role);
        if (c.State.Running) {
          await stopGracefully(docker,c.Id);
          const stopped=await current(role);
          if (stopped.State.Running || stopped.State.ExitCode===137 || stopped.State.OOMKilled) throw new Error("Graceful stop was not proved");
        }
      }
      await assertStopped();
    },
    async infrastructure() {
      await assertStopped(); await checkData();
      if (!plan.networkId) {
        const existing=await docker.json("GET","/networks?filters="+encodeURIComponent(JSON.stringify({name:[plan.network]})));
        if (existing.length) throw new Error("Unrecorded managed network exists; manual recovery required");
        const n=await docker.json("POST","/networks/create",{Name:plan.network,Driver:"bridge",CheckDuplicate:true,Labels:labels});
        plan.networkId=n.Id; await save();
      }
      const net=await docker.network(plan.networkId);
      if (net.Name!==plan.network || net.Labels?.[INSTALLATION_LABEL]!==plan.installationId) throw new Error("Managed network changed");
      for (const role of ["postgres","garage"]) {
        const c=await create(role); if (!c.State.Running) await docker.start(c.Id); await waitHealthy(docker,c.Id);
      }
    },
    async backup() {
      await assertStopped(); await checkData();
      await runIsolated(docker,plan,{cmd:["scripts/bootstrap-helper.mjs","backup"],network:plan.network,
        mounts:[apiMount(bind("/var/run/docker.sock","/var/run/docker.sock",false)),apiMount(bind(plan.paths.private,managedRoot)),
          apiMount(bind(plan.paths.storage,paths.storage)),apiMount(bind(plan.paths.backups,paths.backups,false)),
          ...plan.backupConfig.map(f=>apiMount(bind(f.source,f.path)))]});
      plan.backupCompletedAt=new Date().toISOString();
    },
    async verifyBackup() {
      await runIsolated(docker,plan,{cmd:["scripts/bootstrap-helper.mjs","verify-backup"],
        mounts:[apiMount(bind(plan.paths.private,managedRoot)),apiMount(bind(plan.paths.backups,paths.backups))]});
    },
    async register() {
      await assertStopped();
      const stateName=plan.managed.volumes.gateway_state.name;
      if (!plan.gatewayCreated) {
        let existing;
        try {existing=await docker.json("GET","/volumes/"+stateName);} catch(e) {if(e.status!==404) throw e;}
        if (existing) throw new Error("Unrecorded gateway state volume exists; manual recovery required");
        await docker.json("POST","/volumes/create",{Name:stateName,Driver:"local",Labels:labels});
        plan.gatewayCreated=true; await save();
      }
      const stateMount={Type:"volume",Source:stateName,Target:paths.gateway,ReadOnly:false};
      if (!plan.gatewayInitialized) {
        if (plan.gatewayInitializing) throw new Error("Interrupted gateway initializer; inspect private state without resetting it");
        plan.gatewayInitializing=true; await save();
        await runIsolated(docker,plan,{cmd:["-e",`const fs=require('node:fs');if(fs.readdirSync('${paths.gateway}').length)throw Error('not fresh');fs.chownSync('${paths.gateway}',1000,1000)`],capAdd:["CHOWN"],mounts:[stateMount]});
        await runIsolated(docker,plan,{image:plan.release.gateway,user:"1000:1000",cmd:["updater/gateway.mjs","--initialize-state"],
          env:["ENDER_UPDATE_GATEWAY_STATE_ROOT="+paths.gateway],mounts:[stateMount]});
        plan.gatewayInitialized=true; await save();
      }
      for (const role of ["app","cleanup","gateway","worker",...(plan.caddy?["caddy"]:[])]) await create(role);
      const services={};
      for (const role of ROLES) {
        const c=await create(role);
        services[role]={name:c.Name.slice(1),fingerprint:containerFingerprint(c,{networkIds:{[plan.network]:plan.networkId}}),
          ...(!["app","cleanup"].includes(role)?{imageId:c.Image}:{})};
      }
      verifyGatewayMounts(await create("gateway"),await create("worker"));
      const engine={format:1,dockerId:plan.dockerId,project:plan.project,network:{name:plan.network,id:plan.networkId},services,
        initialImage:plan.release.app,selectionRoot:paths.selection,gatewaySecretFile:paths.secret,imageStore:plan.store,
        backup:{root:paths.backups,storageRoot:paths.storage,storageId:plan.storageId,configuration:plan.backupConfig.map(({name,path})=>({name,path}))}};
      validateRegistration(engine);
      const config={format:1,installationId:plan.installationId,updaterVersion:"1.0.0",platform:plan.platform,
        currentVersion:plan.release.version,timeZone:plan.timeZone,trustedKeys:plan.release.trustedKeys,source:plan.release.source,
        paths:controllerPaths,backupDirectory:paths.backups,engine};
      validateConfig(config);
      await atomicWriteJson(join(managedRoot,"config/config.json"),config);
      plan.config=config;
    },
    async activate() {
      for (const role of ["gateway","app","cleanup","worker",...(plan.caddy?["caddy"]:[])]) {
        const c=await create(role); if (!c.State.Running) await docker.start(c.Id);
        if (["app","worker"].includes(role)) await waitHealthy(docker,c.Id);
      }
      // The worker initializes an empty status directory before this projection.
      await atomicWriteJson(join(managedRoot,"status/backup-complete.json"),{installationId:plan.installationId,jobId:plan.backupId,completedAt:plan.backupCompletedAt},0o644);
    },
    async verifyActive() {
      const selected=await readJson(join(managedRoot,"selection/selection.json"),4096);
      if (selected.installationId!==plan.installationId) throw new Error("Managed selection changed identity");
      for (const role of ROLES) {
        const c=await docker.container(plan.config.engine.services[role].name);
        assertRegistered(c,role,plan.config.engine,plan.installationId);
        if (!c.State.Running || c.State.Health && c.State.Health.Status!=="healthy") throw new Error("Managed services are unavailable");
        if (["app","cleanup"].includes(role) && c.Config.Image!==selected.image) throw new Error("Installed app differs from durable selection");
      }
    }
  };
}

export async function bootstrap(input,docker=new DockerClient()) {
  const release=validateBootstrapRelease(input.release);
  validateEndpoint(process.env.ENDER_HOST_OS,process.env.ENDER_DOCKER_ENDPOINT,(await docker.version()).Os);
  if (input.acknowledge!=="seven-day-policy-and-no-external-writers") throw new Error("Acknowledge the seven-day update policy, downtime and exclusive storage writers before enabling updates");
  for (const ref of [release.app,release.gateway]) if (!await docker.image(ref)) await docker.pull(ref,(await docker.version()).Os+"/"+(await docker.version()).Arch);
  const lock=await lockJournal(managedRoot);
  try {
    let plan;
    try {plan=await readJson(join(managedRoot,"intent.json"),4*1024*1024);} catch(e) {if(e.code!=="ENOENT") throw e;}
    if (plan) assertBootstrapResume(plan,{release,dockerId:process.env.ENDER_DOCKER_ID,context:process.env.ENDER_DOCKER_CONTEXT});
    else {
      plan=await inspectLegacy(docker,input.compose,release,input.layout);
      plan.stage="prepared"; plan.ids={}; plan.fingerprints={};
      await writeFile(join(managedRoot,"in-progress"),"Managed adoption intent preparation; preserve this directory for local recovery.\n",{flag:"wx",mode:0o600});
      for (const dir of ["requests","journal","status","selection","config"]) await mkdir(join(managedRoot,dir),{mode:0o700});
      await chown(join(managedRoot,"requests"),1000,1000);
      await chmod(join(managedRoot,"status"),0o755);
      await atomicWriteJson(join(managedRoot,"selection/selection.json"),{format:1,installationId:plan.installationId,version:release.version,image:release.app});
      await writeFile(join(managedRoot,"secret"),randomBytes(32).toString("hex"),{flag:"wx",mode:0o644});
      if (plan.caddy) {
        await writeFile(join(managedRoot,"Caddyfile"),await readFile(new URL("../docker/Caddyfile",import.meta.url)),{flag:"wx",mode:0o644});
        plan.paths.caddyfile=join(plan.paths.private,"Caddyfile");
      }
      plan.managed=await managedProject(plan);
      await atomicWriteJson(join(managedRoot,"compose.json"),plan.managed);
      await atomicWriteJson(join(managedRoot,"intent.json"),plan);
    }
    const self=await docker.container(hostname());
    if (requireMount(self,managedRoot,true).Source!==plan.paths.private) throw new Error("Adoption state mount changed");
    await adoptInstallation(plan,runtimeFor(docker,plan));
    return plan;
  } finally {await lock.close();}
}
if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  try {let bytes="";for await(const chunk of process.stdin){bytes+=chunk;if(bytes.length>4*1024*1024)throw Error("input too large");}
    await bootstrap(JSON.parse(bytes));process.stdout.write("Managed updates enabled. Original containers and verified backup retained.\n");
  } catch(e) {process.stderr.write("Managed setup stopped: "+e.message+"\nNo automatic data restore or storage replacement was attempted.\n");process.exitCode=1;}
}
