import { randomBytes, randomUUID } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { hostname } from "node:os";
import { join, posix } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { containerEnv, containerFingerprint, requireMount } from "../updater/engine-registration.mjs";
import { databaseSettings, migrationLedger } from "../updater/engine-migrations.mjs";
import { isTimeZone } from "../updater/state.mjs";
import { paths, sameHostPath } from "./bootstrap-policy.mjs";
import { apiMount, bind } from "./bootstrap-compose.mjs";
import { runIsolated } from "./bootstrap-container.mjs";
import { readLayoutEvidence } from "./bootstrap-layout.mjs";


export const localRoot = "/installation";
export const managedRoot = "/managed";
export const legacyRoles = ["app","cleanup","postgres","garage","caddy"];

export async function assertPlainVolume(docker,mount) {
  if (mount.Type !== "volume" || !mount.Name) throw new Error("Expected a named installation volume");
  const v = await docker.json("GET","/volumes/"+encodeURIComponent(mount.Name));
  if (v.Name !== mount.Name || v.Mountpoint !== mount.Source || v.Driver !== "local" || v.Scope !== "local"
    || Object.keys(v.Options ?? {}).length) throw new Error("Custom storage volumes need manual adoption");
  return v.Name;
}

function strictEnvironment(source, actual) {
  const env = containerEnv(actual);
  for (const [k,v] of Object.entries(source.environment ?? {})) {
    if (env.get(k) !== String(v)) throw new Error("Saved Compose settings differ from the running installation");
  }
}

export async function inspectLegacy(docker, rendered, release, metadata) {
  const os=process.env.ENDER_HOST_OS;
  const {name:project,services} = rendered;
  if (!/^[a-z0-9][a-z0-9_-]{0,80}$/.test(project) || !services.app || !services.garage || !services.postgres || !services.cleanup
    || Object.keys(services).some(k=>![...legacyRoles,"s3-init","migrate","bootstrap-admin"].includes(k))) {
    throw new Error("Custom Compose projects require manual adoption");
  }
  const info = await docker.info(), version = await docker.version();
  if (info.ID !== process.env.ENDER_DOCKER_ID || version.Os !== "linux" || !isTimeZone(process.env.ENDER_HOST_TIMEZONE)) {
    throw new Error("Docker identity, platform or explicit host time zone is unavailable");
  }
  const self = await docker.container(hostname());
  if (!self || self.Config.Image !== release.worker) throw new Error("Bootstrap helper differs from the reviewed worker image");
  const hostInstall = requireMount(self,localRoot,false).Source;
  const src = {private:requireMount(self,managedRoot,true).Source};
  if (src.private !== posix.join(hostInstall,".managed")) throw new Error("Private installation directory does not match");
  const filters = encodeURIComponent(JSON.stringify({label:["com.docker.compose.project="+project]}));
  const candidates = await docker.json("GET","/containers/json?all=1&filters="+filters);
  const originals = {};
  const inspected = {};
  for (const entry of candidates) {
    const role = entry.Labels?.["com.docker.compose.service"];
    if (!services[role] || !legacyRoles.includes(role) && entry.State === "running") throw new Error("Unknown or active setup service in the installation");
    if (!legacyRoles.includes(role)) continue;
    if (originals[role]) throw new Error("Duplicate Compose service");
    const c = await docker.container(entry.Id);
    const working = c.Config.Labels["com.docker.compose.project.working_dir"];
    if (!sameHostPath(os,working,process.env.ENDER_HOST_INSTALL) && working !== hostInstall) throw new Error("Compose project belongs to another installation folder");
    if (!c.State.Running || c.State.Paused || c.HostConfig.Privileged || c.HostConfig.VolumesFrom?.length
      || Object.keys(c.NetworkSettings.Networks).length !== 1 || c.State.OOMKilled) throw new Error("Expected standard running source services");
    strictEnvironment(services[role],c);
    if (c.HostConfig.RestartPolicy?.Name!=="unless-stopped" || c.Config.User
      || c.HostConfig.CapAdd?.length || c.HostConfig.Devices?.length || c.HostConfig.ExtraHosts?.length
      || c.HostConfig.PidMode || c.HostConfig.IpcMode && !["private","shareable"].includes(c.HostConfig.IpcMode)) throw new Error("Custom runtime settings require manual adoption");
    const expectedPorts={};
    for (const p of services[role].ports ?? []) (expectedPorts[p.target+"/"+(p.protocol??"tcp")]??=[]).push({HostIp:p.host_ip??"",HostPort:String(p.published)});
    if (!isDeepStrictEqual(c.HostConfig.PortBindings??{},expectedPorts)) throw new Error("Published source ports differ from saved settings");
    originals[role] = {id:c.Id,image:c.Image,name:c.Name.slice(1),fingerprint:containerFingerprint(c),runtime:c};
    inspected[role] = c;
  }
  for (const role of legacyRoles.filter(r=>services[r])) if (!inspected[role]) throw new Error("Missing running installation service");
  const {app,postgres,garage,cleanup,caddy} = inspected;
  if (app.Mounts.length !== 2 || cleanup.Mounts.length || postgres.Mounts.length !== 1 || garage.Mounts.length !== 3
    || (caddy && caddy.Mounts.length !== 3)) throw new Error("Custom source mounts require manual adoption");
  const sourceNetwork = Object.values(app.NetworkSettings.Networks)[0].NetworkID;
  const known = new Set(Object.values(originals).map(v=>v.id));
  const net = await docker.network(sourceNetwork);
  if (net.Driver !== "bridge" || net.Labels?.["com.docker.compose.project"] !== project
    || Object.keys(net.Containers ?? {}).some(id=>!known.has(id))
    || Object.values(inspected).some(c=>Object.values(c.NetworkSettings.Networks)[0].NetworkID !== sourceNetwork)) {
    throw new Error("Source bridge has unregistered endpoints");
  }
  src.storage = requireMount(garage,"/var/lib/garage/data",true).Source;
  src.backups = requireMount(app,"/status/backups",false).Source;
  src.garageConfig = requireMount(garage,"/etc/garage.toml",false).Source;
  if (src.storage !== requireMount(app,paths.storage,false).Source || posix.basename(src.storage) !== "objects"
    || src.garageConfig !== posix.join(hostInstall,"garage.toml")
    || requireMount(garage,"/var/lib/garage/data",true).Type !== "bind"
    || requireMount(app,"/status/backups",false).Type !== "bind"
    || [src.storage,src.backups,src.private].some((p,i,all)=>all.some((q,j)=>i!==j && (p===q || p.startsWith(q+"/"))))) {
    throw new Error("Original data, backups or Garage configuration does not match");
  }
  const pgVolume = await assertPlainVolume(docker,requireMount(postgres,"/var/lib/postgresql/data",true));
  const metaVolume = await assertPlainVolume(docker,requireMount(garage,"/var/lib/garage/meta",true));
  for (const [role,target,name] of [["postgres","/var/lib/postgresql/data",pgVolume],["garage","/var/lib/garage/meta",metaVolume]]) {
    const v = services[role].volumes.find(v=>v.target === target);
    if (v?.type !== "volume" || rendered.volumes?.[v.source]?.name !== name) throw new Error("Original named storage differs from saved Compose");
  }
  const storage = services.garage.volumes.find(v=>v.target === "/var/lib/garage/data");
  const appStorage = services.app.volumes.find(v=>v.target===paths.storage);
  const record = (await readFile(join(localRoot,".setup-storage-path"),"utf8")).trimEnd();
  if (storage?.type !== "bind" || appStorage?.type !== "bind" || !sameHostPath(os,storage.source,appStorage.source)
    || !sameHostPath(os,storage.source,record+"/objects")) throw new Error("Saved installation storage path differs from Compose");
  const storageId = (await readFile(join(localRoot,".env.storage-identity"),"utf8")).trimEnd();
  if (!/^[a-f0-9]{32}$/.test(storageId)) throw new Error("Original storage identity is missing");
  const ports = services.app.ports;
  if (ports?.length !== 1 || ports[0].target !== 3000 || ports[0].host_ip !== "127.0.0.1" || ports[0].protocol !== "tcp"
    || !/^\d+$/.test(ports[0].published) || app.NetworkSettings.Ports["3000/tcp"]?.[0]?.HostPort !== String(ports[0].published)) {
    throw new Error("Unsupported public application port");
  }
  databaseSettings(containerEnv(app),postgres);
  const appEnv = containerEnv(app), garageEnv = containerEnv(garage);
  if (appEnv.get("S3_ENDPOINT") !== "http://garage:3900" || appEnv.get("S3_REGION") !== "garage"
    || [["S3_BUCKET","GARAGE_DEFAULT_BUCKET"],["S3_ACCESS_KEY_ID","GARAGE_DEFAULT_ACCESS_KEY"],["S3_SECRET_ACCESS_KEY","GARAGE_DEFAULT_SECRET_KEY"]]
      .some(([a,g])=>!appEnv.get(a)||appEnv.get(a)!==garageEnv.get(g))) throw new Error("External or unregistered object storage");
  const {store,devices} = await readLayoutEvidence(metadata,info,os);
  const installationId = randomUUID();
  const plan = {format:1,installationId,project,context:process.env.ENDER_DOCKER_CONTEXT,dockerId:info.ID,platform:version.Os+"/"+version.Arch,
    timeZone:process.env.ENDER_HOST_TIMEZONE,release,paths:src,originals,services,ports,pgVolume,metaVolume,
    sourceNetwork,network:"enderchest-"+installationId,pgImage:postgres.Image,garageImage:garage.Image,store,devices,storageId,
    publicLinkSecret:randomBytes(32).toString("hex"), backupId:randomUUID(),backupConfig:[]};
  if (caddy) {
    src.caddyfile = requireMount(caddy,"/etc/caddy/Caddyfile",false).Source;
    if (src.caddyfile !== posix.join(hostInstall,"Caddyfile")) throw new Error("Unregistered public proxy configuration");
    plan.caddy = {image:caddy.Image,data:await assertPlainVolume(docker,requireMount(caddy,"/data",true)),
      config:await assertPlainVolume(docker,requireMount(caddy,"/config",true))};
  }
  for (const name of [".env",".env.storage-identity",".setup-storage-path","garage.toml",...(services.caddy ? ["Caddyfile"]:[])]) {
    if (await realpath(join(localRoot,name)) !== join(localRoot,name)) throw new Error("Private installation configuration cannot be a link");
    plan.backupConfig.push({name:name.replace(/^\./,""),source:posix.join(hostInstall,name),path:"/run/enderchest-install/"+name});
  }
  if (services.app.environment.PUBLIC_APP_URL) plan.backupConfig.push({name:"env.public",source:posix.join(hostInstall,".env.public"),path:"/run/enderchest-install/.env.public"});
  for (const ref of [release.app,release.gateway,release.worker]) {
    const image = await docker.image(ref);
    if (!image?.RepoDigests?.includes(ref) || image.Os !== version.Os || image.Architecture !== version.Arch
      || ref === release.app && image.Config.Labels?.["org.opencontainers.image.version"] !== release.version) throw new Error("Reviewed release images must be present with matching digests, architecture and version");
  }
  const inventory = JSON.parse((await runIsolated(docker,plan,{image:release.app,cmd:["scripts/apply-migrations.mjs","inventory"],output:true})).toString());
  const oldInventory = JSON.parse((await docker.exec(app.Id,["node","-e",
    "const fs=require('node:fs'),crypto=require('node:crypto');console.log(JSON.stringify(fs.readdirSync('/app/migrations').filter(f=>f.endsWith('.sql')).sort().map(name=>({name,sha256:crypto.createHash('sha256').update(fs.readFileSync('/app/migrations/'+name)).digest('hex')}))))"])).toString());
  const ledger = await migrationLedger(docker,postgres,databaseSettings(appEnv,postgres));
  if (!inventory.length || !isDeepStrictEqual(inventory,release.migrations) || !isDeepStrictEqual(oldInventory,inventory) || !ledger.exists || ledger.rows.length!==inventory.length ||
    ledger.rows.some((r,i)=>r.name!==inventory[i].name || r.sha256!==null && r.sha256!==inventory[i].sha256)) {
    throw new Error("Bootstrap requires the original, already applied schema inventory");
  }
  plan.originalVersion = (await docker.exec(app.Id,["node","-p","require('/app/package.json').version"])).toString().trim();
  const pkg = await runIsolated(docker,plan,{image:release.app,cmd:["-p","require('/app/package.json').version"],output:true});
  if (pkg.toString().trim() !== release.version) throw new Error("Application package version differs from the release");
  await runIsolated(docker,plan,{cmd:["scripts/bootstrap-helper.mjs","probe"],env:["ENDER_PROBE="+JSON.stringify({store,devices,storageId})],
    mounts:[apiMount(bind(src.storage,paths.storage)),...store.filesystems.map(f=>apiMount(bind(f.source,f.target)))]});
  return plan;
}
