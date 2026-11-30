import { randomUUID } from "node:crypto";
import { IMAGE_REFERENCE, IMAGE_ID } from "../updater/docker.mjs";
import { isUuid } from "../updater/state.mjs";
import { runIsolated, waitHealthy } from "./bootstrap-container.mjs";
import { apiMount, bind, engineSpec } from "./bootstrap-compose.mjs";
import { hostname } from "node:os";
import { lstat, readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { DockerClient } from "../updater/docker.mjs";
import { openGarage, ensureBackupSpace, summarizeObjects, createVerifiedBackup, verifyBackup } from "../updater/backup.mjs";
import { databaseSize, dumpDatabase } from "../updater/engine-migrations.mjs";
import { readJson } from "../updater/state.mjs";
import { paths, verifyStorageIdentity } from "./bootstrap-policy.mjs";

export async function verifyMountedStore(store,devices,mountInfo) {
  const mounts = mountInfo.trimEnd().split("\n").map(line=>line.split(" "));
  for (const [i,fs] of store.filesystems.entries()) {
    const entry = mounts.find(row=>row[4]===fs.target);
    if (!entry || entry[2]!==devices[i].device || entry[3]!==devices[i].root || !entry[5].split(",").includes("ro")) {
      throw new Error("Daemon and worker image store mount identities differ");
    }
    for (const dir of fs.directories) {
      const p = join(fs.target,dir);
      if (await realpath(p)!==p || !(await lstat(p)).isDirectory()
        || mounts.some(row=>row[4]!==fs.target && p.startsWith(row[4]+"/") && row[4].startsWith(fs.target+"/"))) {
        throw new Error("Image store has missing or shadowed content");
      }
    }
  }
}

async function backup() {
  const plan = await readJson("/managed/intent.json",4*1024*1024);
  const docker = new DockerClient();
  const {installationId,backupId:jobId} = plan;
  const selection = {version:plan.originalVersion,image:plan.originals.app.image};
  const self = await docker.container(hostname());
  const pg = await docker.container(plan.ids.postgres), garage = await docker.container(plan.ids.garage);
  const check = async () => {
    await verifyStorageIdentity(paths.storage,plan.storageId);
    for (const old of Object.values(plan.originals)) {
      const original = await docker.container(old.id);
      if (original?.State.Running !== false || original.State.Status !== "exited" || original.State.ExitCode === 137) throw new Error("Legacy writer is not safely stopped");
    }
    const net = await docker.network(plan.networkId);
    const known = new Set([pg.Id,garage.Id,self.Id]);
    if (net.Id!==plan.networkId || Object.keys(net.Containers).length!==3 || Object.keys(net.Containers).some(id=>!known.has(id))
      || [pg,garage].some(c=>c.Config.Labels?.["io.enderchest.installation"]!==installationId
        || Object.keys(c.HostConfig.PortBindings ?? {}).length || c.State.Health?.Status!=="healthy")) throw new Error("Adoption backup lacks exclusive service access");
  };
  await check();
  const options = {root:paths.backups,jobId,installationId,selection};
  try { await verifyBackup(paths.backups,options); return; } catch (e) { if(e.code!=="ENOENT") throw e; }
  const env = new Map(Object.entries(plan.services.app.environment));
  const db = Object.fromEntries(env);
  const store = openGarage(env);
  try {
    const budget = await ensureBackupSpace(paths.backups,{...await summarizeObjects(store),databaseBytes:await databaseSize(docker,pg,db)});
    await createVerifiedBackup({...options,configuration:plan.backupConfig,store,assertQuiescent:check,
      dump:dest=>dumpDatabase(docker,pg,db,dest,budget)});
  } finally { store.close(); }
}

export async function verifiedRecoverySelection(root,jobId,installationId) {
  if (!isUuid(jobId) || !isUuid(installationId)) throw new Error("Recovery requires a registered backup UUID");
  const {selection}=await readJson(join(root,jobId,"completion.json"),1024*1024);
  if (!selection || !IMAGE_REFERENCE.test(selection.image) && !IMAGE_ID.test(selection.image)) throw new Error("Invalid recovery image");
  await verifyBackup(root,{installationId,jobId,selection});
  return selection;
}

export async function runRecovery(plan,jobId,restore,{docker=new DockerClient(),backupRoot=paths.backups}={}) {
  const selection=await verifiedRecoverySelection(backupRoot,jobId,plan.installationId);
  if (!restore) {process.stdout.write(selection.image+"\n");return;}
  const image=await docker.image(selection.image);
  if (!image || IMAGE_ID.test(selection.image) && selection.image!==plan.originals.app.image
    || IMAGE_REFERENCE.test(selection.image) && !image.RepoDigests?.includes(selection.image)) throw new Error("Verified previous image must be available locally; no source build is allowed");
  const project="enderchest-recovery-"+randomUUID(),labels={"com.docker.compose.project":project,"io.enderchest.recovery":jobId};
  const names=["postgres","garage","app"].map(role=>project+"-"+role);
  for (const name of names) if (await docker.container(name)) throw new Error("Recovery project is already in use");
  const volumes={};
  for (const role of ["postgres","meta","objects"]) {
    const name=project+"-"+role;
    let exists;
    try {exists=await docker.json("GET","/volumes/"+name);}catch(e){if(e.status!==404)throw e;}
    if (exists) throw new Error("Recovery volume already exists");
    await docker.json("POST","/volumes/create",{Name:name,Labels:labels});volumes[role]=name;
  }
  await docker.json("POST","/networks/create",{Name:project,Driver:"bridge",Labels:labels,CheckDuplicate:true});
  const volume=(Source,Target)=>({Type:"volume",Source,Target,ReadOnly:false});
  const env=Object.entries(plan.services.app.environment).map(([k,v])=>k+"="+v);
  const create=async(role,Image,Cmd,mounts,Environment,ports)=>{
    const spec={Image,Cmd,Env:Environment,Healthcheck:engineSpec(plan.managed,role).Healthcheck,Labels:{...labels,"com.docker.compose.service":role},
      HostConfig:{NetworkMode:project,Mounts:mounts,RestartPolicy:{Name:"no"},...(ports?{PortBindings:ports}:{})},
      NetworkingConfig:{EndpointsConfig:{[project]:{Aliases:[role]}}}};
    if (role==="app") spec.HostConfig.Init=true;
    if (ports) spec.ExposedPorts=Object.fromEntries(Object.keys(ports).map(p=>[p,{}]));
    const {Id}=await docker.create(project+"-"+role,spec,plan.platform);
    await docker.start(Id);return Id;
  };
  const generation=join(plan.paths.backups,jobId);
  const pg=await create("postgres",plan.pgImage,undefined,[volume(volumes.postgres,"/var/lib/postgresql/data"),
    apiMount(bind(join(generation,"database.dump"),"/run/recovery.dump"))],Object.entries(plan.services.postgres.environment).map(([k,v])=>k+"="+v));
  const garage=await create("garage",plan.garageImage,plan.services.garage.command,[volume(volumes.meta,"/var/lib/garage/meta"),
    volume(volumes.objects,"/var/lib/garage/data"),apiMount(bind(join(generation,"config/garage.toml"),"/etc/garage.toml"))],
    Object.entries(plan.services.garage.environment).map(([k,v])=>k+"="+v));
  // Existing pinned images carry their normal health checks.
  await waitHealthy(docker,pg);await waitHealthy(docker,garage);
  await docker.exec(pg,["sh","-c",'pg_restore --username="$POSTGRES_USER" --dbname="$POSTGRES_DB" --clean --if-exists --exit-on-error /run/recovery.dump'],{timeout:30*60*1000});
  await runIsolated(docker,plan,{image:selection.image,cmd:["/app/scripts/storage-archive.mjs","restore","/backup"],network:project,env,
    mounts:[apiMount(bind(join(generation,"storage"),"/backup"))]});
  const app=await create("app",selection.image,["node","/app/node_modules/next/dist/bin/next","start"],[],env,
    {"3000/tcp":[{HostIp:"127.0.0.1",HostPort:"0"}]});
  await waitHealthy(docker,app);
  await docker.exec(app,["node","/app/scripts/verify-storage.mjs"],{timeout:30*60*1000});
  await docker.stop(garage);await docker.start(garage);await waitHealthy(docker,garage);
  await docker.exec(app,["node","/app/scripts/verify-storage.mjs"],{timeout:30*60*1000});
  const port=(await docker.container(app)).NetworkSettings.Ports["3000/tcp"][0].HostPort;
  process.stdout.write("Recovery drill passed: http://localhost:"+port+"\nIsolated project and volumes retained: "+project+"\n");
}

if (process.argv[1]?.endsWith("/bootstrap-helper.mjs")) {
  try {
    if (process.argv[2]==="probe") {
      const {store,devices,storageId} = JSON.parse(process.env.ENDER_PROBE);
      await verifyStorageIdentity(paths.storage,storageId);
      await verifyMountedStore(store,devices,await readFile("/proc/self/mountinfo","utf8"));
    } else if(process.argv[2]==="backup") await backup();
    else if (process.argv[2]==="verify-backup") {
      const plan=await readJson("/managed/intent.json",4*1024*1024);
      await verifyBackup(paths.backups,{installationId:plan.installationId,jobId:plan.backupId,
        selection:{version:plan.originalVersion,image:plan.originals.app.image}});
    }
    else if (["recovery-image","recovery"].includes(process.argv[2])) await runRecovery(await readJson("/managed/intent.json",4*1024*1024),process.env.ENDER_RECOVERY_JOB,process.argv[2]==="recovery");
    else throw new Error("Unknown bootstrap helper operation");
  } catch { process.stderr.write("Bootstrap filesystem or private backup verification failed.\n"); process.exitCode=1; }
}
