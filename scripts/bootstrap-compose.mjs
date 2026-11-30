import { readFile } from "node:fs/promises";
import { posix } from "node:path";
import { INSTALLATION_LABEL } from "../updater/engine-registration.mjs";
import { paths } from "./bootstrap-policy.mjs";

export const bind = (source,target,read_only = true) => ({type:"bind",source,target,read_only,bind:{create_host_path:false}});
const volume = (source,target) => ({type:"volume",source,target});
export function apiMount(m) {
  return {Type:m.type,Source:m.source,Target:m.target,ReadOnly:!!m.read_only,
    ...(m.type === "bind" ? {BindOptions:{CreateMountpoint:false}} : {})};
}
export async function managedProject(plan) {
  const {installationId, release, paths:src, services:old, network, project} = plan;
  const base = JSON.parse(await readFile(new URL("../docker/compose.managed.yml",import.meta.url),"utf8"));
  const services = base.services;
  const db = "postgres_data", meta = "garage_meta", state = "gateway_state";
  const volumes = Object.fromEntries([[db,plan.pgVolume],[meta,plan.metaVolume],[state,"enderchest-"+installationId+"-gateway"]]
    .map(([k,name])=>[k,{external:true,name}]));
  const local = sub => posix.join(src.private,sub);
  const stateMount = (name, target, ro = false) => bind(local(name),target,ro);
  const secret = stateMount("secret",paths.secret,true);
  const requests = stateMount("requests",paths.requests);
  const status = stateMount("status",paths.status,true);
  const storage = bind(src.storage,paths.storage);
  Object.assign(services.postgres,{image:plan.pgImage,environment:old.postgres.environment,healthcheck:old.postgres.healthcheck,
    volumes:[volume(db,"/var/lib/postgresql/data")]});
  Object.assign(services.garage,{image:plan.garageImage,environment:old.garage.environment,command:old.garage.command,healthcheck:old.garage.healthcheck,
    volumes:[bind(src.garageConfig,"/etc/garage.toml"),volume(meta,"/var/lib/garage/meta"),bind(src.storage,"/var/lib/garage/data",false)]});
  Object.assign(services.app,{image:release.app,healthcheck:old.app.healthcheck,
    environment:{...old.app.environment,ENDER_UPDATE_INSTALLATION_ID:installationId,
      ENDER_LOCAL_LINK_ORIGIN:"http://localhost:"+plan.ports[0].published,
      PRESIGNED_URL_MODE:"app",PUBLIC_LINK_SECRET:old.app.environment.PUBLIC_LINK_SECRET || plan.publicLinkSecret},
    volumes:[storage,status,requests]});
  Object.assign(services.cleanup,{image:release.app,environment:{...old.cleanup.environment,ENDER_CLEANUP_ORIGIN:"http://gateway:3000"}});
  Object.assign(services.gateway,{image:release.gateway,environment:{ENDER_UPDATE_INSTALLATION_ID:installationId,
    ENDER_UPDATE_PUBLIC_ORIGIN:old.app.environment.PUBLIC_APP_URL || ""},ports:plan.ports,
    volumes:[status,secret,volume(state,paths.gateway)]});
  Object.assign(services.worker,{image:release.worker,environment:{ENDER_UPDATE_CONFIG:paths.private + "/config.json"},
    volumes:[bind("/var/run/docker.sock","/var/run/docker.sock",false),bind(local("config"),paths.private),
      secret,requests,{...status,read_only:false},stateMount("journal",paths.journal),stateMount("selection",paths.selection),
      storage,bind(src.backups,paths.backups,false),...plan.backupConfig.map(f => bind(f.source,f.path)),
      ...plan.store.filesystems.map(m => bind(m.source,m.target))]});
  if (old.caddy) {
    const c = plan.caddy;
    volumes.caddy_data = {external:true,name:c.data};
    volumes.caddy_config = {external:true,name:c.config};
    services.caddy = {image:c.image,restart:"unless-stopped",environment:{...old.caddy.environment,ENDER_BACKEND:"gateway:3000"},
      ports:old.caddy.ports,volumes:[bind(src.caddyfile,"/etc/caddy/Caddyfile"),volume("caddy_data","/data"),volume("caddy_config","/config")]};
  }
  for (const [role,service] of Object.entries(services)) {
    Object.assign(service,{container_name:"enderchest-"+installationId+"-"+role,
      pull_policy:"never",labels:{[INSTALLATION_LABEL]:installationId},networks:{managed:{aliases:[role]}}});
  }
  return {name:project,services,volumes,networks:{managed:{external:true,name:network}}};
}

function duration(value) {
  if (typeof value === "number") return value;
  const match = /^(\d+)(ns|us|ms|s|m)$/.exec(value);
  if (!match) throw new Error("Unsupported Compose health duration");
  return Number(match[1])*({ns:1,us:1000,ms:1000000,s:1000000000,m:60000000000}[match[2]]);
}
// Engine create is intentional: Compose reconciliation discovers even stopped
// legacy containers by project/service labels. Adoption must retain those IDs.
export function engineSpec(project, role) {
  const service = project.services[role], network = project.networks.managed.name;
  const host = {NetworkMode:network,RestartPolicy:{Name:service.restart},Mounts:(service.volumes ?? []).map(m => apiMount(
    m.type === "volume" ? {...m,source:project.volumes[m.source].name} : m))};
  if (service.init) host.Init = true;
  const config = {Image:service.image,Labels:{...service.labels,"com.docker.compose.project":project.name,"com.docker.compose.service":role},
    Env:Object.entries(service.environment ?? {}).map(([k,v])=>k+"="+v), HostConfig:host,
    NetworkingConfig:{EndpointsConfig:{[network]:{Aliases:[role]}}}};
  if (service.user) config.User = service.user;
  if (service.command) config.Cmd = service.command;
  if (service.healthcheck) {
    const h = service.healthcheck;
    config.Healthcheck = {Test:h.test,...(h.retries ? {Retries:h.retries} : {})};
    for (const [key,member] of [["interval","Interval"],["timeout","Timeout"],["start_period","StartPeriod"]]) {
      if (h[key]) config.Healthcheck[member] = duration(h[key]);
    }
  }
  for (const port of service.ports ?? []) {
    const name = port.target+"/"+(port.protocol ?? "tcp");
    (config.ExposedPorts ??= {})[name] = {};
    ((host.PortBindings ??= {})[name] ??= []).push({HostIp:port.host_ip ?? "",HostPort:String(port.published)});
  }
  return config;
}
