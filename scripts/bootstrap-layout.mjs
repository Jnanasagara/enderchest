import { posix } from "node:path";

function fail() { throw new Error("Docker image storage layout could not be verified for the selected daemon"); }
function flag(argv, name) {
  const values = [];
  for (let i = 1; i < argv.length; i++) {
    if (argv[i] === name) values.push(argv[++i]);
    else if (argv[i].startsWith(name + "=")) values.push(argv[i].slice(name.length + 1));
  }
  if (values.length > 1 || values.some(v => !v)) fail();
  return values[0];
}
function absolute(path) {
  if (typeof path !== "string" || !/^\/[A-Za-z0-9._/-]+$/.test(path) || path === "/" || path !== posix.normalize(path)) fail();
  return path;
}
const filesystem = (source, index, directories) => ({source:absolute(source), target:"/var/lib/enderchest/image-store-" + index, directories});

export function attestLayout(info, evidence) {
  const { dockerArgv, dockerConfig, dockerSocketOwned, nested } = evidence;
  if (!dockerSocketOwned || posix.basename(dockerArgv[0]) !== "dockerd" || !Array.isArray(nested)
    || evidence.dockerTemp || dockerConfig["storage-opts"]?.length || flag(dockerArgv, "--storage-opt")) fail();
  const root = absolute(info.DockerRootDir);
  const configuredRoot = flag(dockerArgv, "--data-root") ?? dockerConfig["data-root"];
  if (configuredRoot && configuredRoot !== root) fail();
  const driver = (info.DriverStatus ?? []).find(row => row[0] === "driver-type")?.[1];
  let backend, attestation;
  let filesystems;
  if (!driver && info.Driver === "overlay2") {
    backend = "classic"; attestation = "docker-info";
    filesystems = [filesystem(root, 0, ["image/overlay2", "overlay2", "tmp"])];
  } else {
    if (driver !== "io.containerd.snapshotter.v1" || !["overlayfs","overlay2"].includes(info.Driver)) fail();
    const { containerArgv, containerConfig: cfg } = evidence;
    if (!evidence.sameMountNamespace || !evidence.containerSocketOwned || posix.basename(containerArgv[0]) !== "containerd"
      || ![2,3].includes(cfg.version) || cfg.imports?.length || Object.keys(cfg.proxy_plugins ?? {}).length
      || Object.keys(cfg.stream_processors ?? {}).length) fail();
    // Never infer a containerd daemon from directory names. Both processes
    // must agree on an observed listening socket and its owner.
    const socket = flag(dockerArgv, "--containerd") ?? dockerConfig.containerd;
    const listen = flag(containerArgv, "--address") ?? cfg.grpc?.address ?? "/run/containerd/containerd.sock";
    if (socket ? absolute(socket) !== absolute(listen) : !evidence.embeddedChild) fail();
    const store = absolute(flag(containerArgv, "--root") ?? cfg.root);
    for (const plugin of Object.values(cfg.plugins ?? {})) {
      if (Object.keys(plugin).some(key => /path|root|address|backend/i.test(key) && plugin[key])) fail();
    }
    if (store === root || evidence.containerTemp) fail();
    backend = "containerd";
    attestation = evidence.hostOS === "windows" ? "desktop-verified" : socket ? "external-config" : "embedded-config";
    filesystems = [filesystem(root,0,["tmp"]),filesystem(store,1,[
      "io.containerd.content.v1.content/blobs/sha256", "io.containerd.content.v1.content/ingest",
      "io.containerd.snapshotter.v1.overlayfs/snapshots",
    ])];
  }
  for (const mount of nested) {
    if (!filesystems.some(f => mount.startsWith(f.source + "/"))) continue;
    if (filesystems.some(f => f.source === mount)) continue;
    if (backend === "classic" && mount.startsWith(root + "/overlay2/") && /^\/[^/]+\/merged$/.test(mount.slice((root + "/overlay2").length))) continue;
    fail(); // split or shadowed stores require a reviewed layout adapter
  }
  return { backend, dockerRootDir:root, attestation, filesystems };
}

// Explicit operator-reviewed evidence; raw argv/config hashes detect accidental
// edits. Ownership and effective settings are a local operator attestation,
// never a downloaded manifest or directory-name guess.
export async function readLayoutEvidence(input, info, hostOS) {
  const { createHash } = await import("node:crypto");
  if (input?.format!==1 || input.dockerId!==info.ID || input.hostOS!==hostOS || !["linux","windows"].includes(hostOS)
    || hostOS==="windows" && input.desktopVmVerified!==true
    || !Array.isArray(input.mounts) || !input.mounts.length) fail();
  const raw = entry => {
    if (typeof entry?.text!=="string" || entry.text.length>1024*1024
      || createHash("sha256").update(entry.text).digest("hex")!==entry.sha256) fail();
    return entry.text;
  };
  const evidence = {...input,dockerArgv:raw(input.dockerArgv).split("\0").filter(Boolean),dockerConfig:JSON.parse(raw(input.dockerConfig)),
    nested:input.mounts.map(m=>m.target)};
  if (input.containerArgv) {
    evidence.containerArgv=raw(input.containerArgv).split("\0").filter(Boolean);
    evidence.containerConfig=parseContainerdConfig(raw(input.containerConfig));
  }
  const store=attestLayout(info,evidence);
  const devices=store.filesystems.map(({source})=>{
    const m=input.mounts.filter(({target})=>target==="/" || source===target || source.startsWith(target+"/"))
      .sort((a,b)=>b.target.length-a.target.length)[0];
    if (!m || !/^\d+:\d+$/.test(m.device) || !m.root?.startsWith("/")) fail();
    return {device:m.device,root:posix.join(m.root,posix.relative(m.target,source))};
  });
  return {store,devices};
}

// Only documented simple effective config is supported. Imports, plugin
// overrides and custom syntax require manual adoption; no host Python needed.
export function parseContainerdConfig(text) {
  const cfg={}; let table="";
  for (const original of text.split("\n")) {
    const line=original.trim();
    if (!line || line.startsWith("#")) continue;
    if (line==="[grpc]") {table="grpc";cfg.grpc={};continue;}
    const m=/^(version|root|state|address)\s*=\s*(\d+|"[^"\\]*")\s*(?:#.*)?$/.exec(line);
    if (!m || (table==="grpc" ? m[1]!=="address" : !["version","root","state"].includes(m[1]))) fail();
    const object=table ? cfg.grpc:cfg;
    if (Object.hasOwn(object,m[1])) fail();
    object[m[1]]=JSON.parse(m[2]);
  }
  return cfg;
}
