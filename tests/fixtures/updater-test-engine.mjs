import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, mkdir, rm, writeFile, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { DockerClient } from "../../updater/docker.mjs";
import { createEngine } from "../../updater/engine.mjs";
import { INSTALLATION_LABEL, containerFingerprint, manualBackupName, manualBackupSpec } from "../../updater/engine-registration.mjs";

const installationId = "8e7ae1bf-0690-4873-acf7-964739ccdb7e";
const jobId = "93b84af0-d989-4ccb-965a-6c53a47ad47e";
const previous = "ghcr.io/jnanasagara/enderchest@sha256:" + "1".repeat(64);
const target = "ghcr.io/jnanasagara/enderchest@sha256:" + "2".repeat(64);
const previousId = "sha256:" + "a".repeat(64);
const targetId = "sha256:" + "b".repeat(64);
const networkId = "c".repeat(64);
const project = "fixture";
const network = "fixture_default";
const dbEnv = ["POSTGRES_DB=fixture", "POSTGRES_USER=fixture", "POSTGRES_PASSWORD=db-secret"];
const s3Env = ["S3_ENDPOINT=http://garage:3900", "S3_REGION=garage", "S3_BUCKET=fixture",
  "S3_ACCESS_KEY_ID=fixture-access", "S3_SECRET_ACCESS_KEY=fixture-secret"];
const legacy = { name: "001_fixture.sql", sha256: "c".repeat(64) };
const delta = { name: "002_fixture.sql", sha256: "d".repeat(64) };
const endpoint = (name, alias) => ({ NetworkID: networkId, Aliases: [name, alias] });
const mount = (source, target, writable) => ({ Type: "bind", Source: source, Destination: target, RW: writable });
const running = () => ({ Running: true, Status: "running", ExitCode: 0, Health: { Status: "healthy" } });
const stopped = status => ({ Running: false, Status: status, ExitCode: 0 });
const multiplex = output => {
  const bytes = Buffer.from(output);
  const header = Buffer.alloc(8);
  header[0] = 1;
  header.writeUInt32BE(bytes.length, 4);
  return Buffer.concat([header, bytes]);
};

export async function engineFixture(t, { migrations = [legacy, delta], failMigration = false, namedVolumeRole, targetVersion = "0.1.6" } = {}) {
  const root = await mkdtemp(join(tmpdir(), "ender-worker-engine-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const paths = {};
  for (const name of ["journal", "status", "requests", "objects", "backups", "private", "selection", "imagefs"]) {
    paths[name] = join(root, name);
    await mkdir(paths[name]);
  }
  await mkdir(join(paths.imagefs, "containers"));
  await writeFile(join(paths.objects, ".enderchest-storage-id"), "c".repeat(32) + "\n");
  await writeFile(join(paths.objects, "a.bin"), "photo");
  const gatewaySecret = join(paths.private, "gateway-secret");
  const privateConfig = join(paths.private, "enderchest.env");
  await Promise.all([writeFile(gatewaySecret, "e".repeat(64) + "\n"), writeFile(privateConfig, "fixture=config")]);
  await writeFile(join(paths.selection, "selection.json"), JSON.stringify({ format: 1, installationId, version: "0.1.5", image: previous }));
  const data = "/daemon/fixture-storage";
  const roles = ["app", "cleanup", "postgres", "garage", "gateway", "worker"];
  const fixtureId = index => String(index + 1).repeat(64);
  const services = new Map(roles.map((role, index) => {
    const name = "fixture-" + role;
    const Id = fixtureId(index);
    const container = {
      Id, Name: "/" + name, Image: previousId, State: running(), Mounts: [],
      Config: { Image: previous, Hostname: Id.slice(0, 12), Env: [], Cmd: ["npm", "start"],
        Entrypoint: ["docker-entrypoint.sh"], Labels: {
          [INSTALLATION_LABEL]: installationId, "com.docker.compose.project": project, "com.docker.compose.service": role,
        } },
      HostConfig: { NetworkMode: network, RestartPolicy: { Name: "unless-stopped" }, PortBindings: {},
        Memory: role === "app" ? 100_000_000 : 0 },
      NetworkSettings: { Networks: { [network]: endpoint(name, role) }, Ports: {} },
    };
    return [role, container];
  }));
  const app = services.get("app");
  app.Config.Cmd = ["node", "/app/node_modules/next/dist/bin/next", "start"];
  app.HostConfig.Init = true;
  const cleanup = services.get("cleanup");
  cleanup.HostConfig.Init = true;
  const postgres = services.get("postgres");
  const garage = services.get("garage");
  const gateway = services.get("gateway");
  const worker = services.get("worker");
  app.Config.Env = [...dbEnv, "POSTGRES_HOST=postgres", "POSTGRES_PORT=5432", ...s3Env,
    "PUBLIC_APP_URL=https://fixture.example"];
  app.Mounts = [
    mount(data, "/status/storage", false), mount("/daemon/fixture-backups", "/status/backups", false),
    mount("/daemon/fixture-status", paths.status, false), mount("/daemon/fixture-requests", paths.requests, true),
  ];
  const bindConfig = ({ Source, Destination, RW }) => ({ Type: "bind", Source, Target: Destination, ReadOnly: !RW });
  app.HostConfig.Mounts = app.Mounts.map(bindConfig);
  cleanup.Config.Env = ["ENDER_CLEANUP_ORIGIN=http://gateway:3000", "MAINTENANCE_TOKEN=fixture-secret"];
  cleanup.Config.Cmd = ["node", "/app/scripts/cleanup.mjs"];
  postgres.Config.Env = dbEnv;
  postgres.Mounts = [mount("/daemon/fixture-db", "/var/lib/postgresql/data", true)];
  garage.Config.Env = ["GARAGE_DEFAULT_BUCKET=fixture", "GARAGE_DEFAULT_ACCESS_KEY=fixture-access",
    "GARAGE_DEFAULT_SECRET_KEY=fixture-secret"];
  garage.Mounts = [mount(data, "/var/lib/garage/data", true), mount("/daemon/fixture-meta", "/var/lib/garage/meta", true)];
  const gatewayPrivate = {
    Type: "volume", Name: "fixture-gateway", Destination: "/var/lib/enderchest/gateway",
    Source: "/daemon/docker/volumes/fixture-gateway/_data", RW: true,
  };
  gateway.Mounts = [
    mount("/daemon/fixture-status", "/var/lib/enderchest/status", false),
    mount("/daemon/fixture-private/gateway-secret", "/run/secrets/enderchest-gateway-control", false),
    gatewayPrivate,
  ];
  gateway.HostConfig.Mounts = [
    ...gateway.Mounts.slice(0, 2).map(bindConfig),
    { Type: "volume", Source: gatewayPrivate.Name, Target: gatewayPrivate.Destination },
  ];
  worker.Mounts = [
    mount(data, paths.objects, false), mount("/daemon/fixture-backups", paths.backups, true),
    mount("/daemon/fixture-private", paths.private, false),
    mount("/var/run/docker.sock", "/var/run/docker.sock", true),
    ...["journal", "status", "requests", "selection"].map(name => mount("/daemon/fixture-" + name, paths[name], true)),
  ];
  worker.Mounts.push(mount("/daemon/docker", paths.imagefs, false));
  worker.HostConfig.Mounts = [{ Type: "bind", Source: "/daemon/docker", Target: paths.imagefs, ReadOnly: true }];
  const volumes = new Map([[gatewayPrivate.Name, {
    Name: gatewayPrivate.Name, Driver: "local", Scope: "local", Mountpoint: gatewayPrivate.Source, Options: null,
  }]]);
  if (namedVolumeRole) {
    const storage = namedVolumeRole === "app-storage";
    const name = storage ? "fixture-shared-storage" : "fixture-shared-status";
    const source = "/daemon/docker/volumes/" + name + "/_data";
    const attachments = storage ? [[app, "/status/storage"], [worker, paths.objects], [garage, "/var/lib/garage/data"]]
      : [[app, paths.status], [worker, paths.status], [gateway, "/var/lib/enderchest/status"]];
    for (const [container, target] of attachments) {
      const existing = container.Mounts.find(item => item.Destination === target);
      if (namedVolumeRole === "app-status" && container === gateway) {
        container.Mounts = container.Mounts.filter(item => item !== existing);
        container.HostConfig.Mounts = container.HostConfig.Mounts.filter(item => item.Target !== target);
        continue;
      }
      Object.assign(existing, { Type: "volume", Name: name, Source: source });
      const inputs = container.HostConfig.Mounts ??= [];
      const index = inputs.findIndex(item => item.Target === target);
      const input = { Type: "volume", Source: name, Target: target, ReadOnly: !existing.RW };
      if (index === -1) inputs.push(input);
      else inputs[index] = input;
    }
    volumes.set(name, { Name: name, Driver: "local", Scope: "local", Mountpoint: source, Options: null });
  }
  const config = {
    installationId, platform: "linux/amd64", currentVersion: "0.1.5",
    paths: Object.fromEntries(["journal", "status", "requests"].map(name => [name, paths[name]])),
    engine: {
      format: 1, dockerId: "fixture-engine", project, network: { name: network, id: networkId },
      initialImage: previous,
      imageStore: { backend: "classic", dockerRootDir: "/daemon/docker", attestation: "docker-info",
        filesystems: [{ source: "/daemon/docker", target: paths.imagefs, directories: ["containers"] }] },
      selectionRoot: paths.selection, gatewaySecretFile: gatewaySecret,
      services: Object.fromEntries([...services].map(([role, value]) => [role, {
        name: value.Name.slice(1), fingerprint: containerFingerprint(value), imageId: value.Image,
      }])),
      backup: { root: paths.backups, storageRoot: paths.objects, storageId: "c".repeat(32), configuration: [{ name: "enderchest.env", path: privateConfig }] },
    },
  };
  const release = { version: targetVersion, image: target, platforms: ["linux/amd64"], objectFormat: "garage-v1", migrations };
  const job = { id: jobId, previousVersion: "0.1.5", targetVersion: release.version };
  const controls = { maintenance: false, uncertain: false, activeRequests: 0, appHealthy: true, state: [{ ...legacy, sha256: null }],
    daemon: config.engine.dockerId, driver: "overlay2", size: "1000", freeDatabaseKiB: "1000000", failMigration, targetPin: true, migrationStart: 0 };
  const calls = [];
  const containers = new Map([...services.values()].map(value => [value.Id, value]));
  const look = value => containers.get(value) ?? [...containers.values()].find(item => item.Name === "/" + value);
  const foreign = structuredClone(garage);
  foreign.Id = "9".repeat(64);
  foreign.Name = "/unrelated-fixture";
  containers.set(foreign.Id, foreign);
  const executions = new Map();
  const newId = count => count.toString(16).padStart(64, "0");
  let allocation = 50;
  let pulled = false;

  function json(res, value, status = 200) {
    res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(value));
  }
  async function handle(req, res) {
    const requestUrl = new URL(req.url, "http://fixture");
    const path = decodeURIComponent(requestUrl.pathname.slice("/v1.48".length));
    const body = [];
    for await (const bytes of req) body.push(bytes);
    const input = body.length ? JSON.parse(Buffer.concat(body).toString()) : undefined;
    calls.push({ method: req.method, path, query: requestUrl.searchParams, input });
    if (path === "/info") return json(res, { ID: controls.daemon, DockerRootDir: "/daemon/docker",
      Driver: controls.driver, DriverStatus: controls.containerd ? [["driver-type", "io.containerd.snapshotter.v1"]] : [],
    });
    if (path === "/version") return json(res, { Os: "linux", Arch: "amd64" });
    if (path.startsWith("/volumes/")) {
      const volume = volumes.get(path.slice("/volumes/".length));
      return volume ? json(res, volume) : json(res, {}, 404);
    }
    if (path === "/networks/" + networkId) return json(res, {
      Containers: controls.foreignAlias ? { [foreign.Id]: { Name: "unrelated-fixture" } } : {},
      Id: networkId, Name: network, Scope: "local", Driver: "bridge",
      Labels: { [INSTALLATION_LABEL]: installationId, "com.docker.compose.project": project },
    });
    if (path === "/images/create") {
      pulled = requestUrl.searchParams.get("tag") === "sha256:" + "2".repeat(64);
      return res.end(JSON.stringify({ status: "fixture pull" }) + "\n");
    }
    if (path.startsWith("/images/") && path.endsWith("/json")) {
      const ref = path.slice(8, -5);
      if (ref !== previous && (ref !== target || !pulled)) return json(res, {}, 404);
      return json(res, { Id: ref === previous ? previousId : targetId, Os: "linux", Architecture: "amd64",
        RepoDigests: ref === previous || controls.targetPin ? [ref] : [previous], Size: controls.previousImageSize ?? 1200000,
        Config: { Labels: { "org.opencontainers.image.version": ref === previous ? "0.1.5" : targetVersion } },
      });
    }
    if (path === "/containers/create") {
      const name = requestUrl.searchParams.get("name");
      if (look(name)) return json(res, {}, 409);
      const Id = newId(allocation++);
      const { HostConfig, NetworkingConfig, ...Config } = input;
      Config.Hostname ??= Id.slice(0, 12);
      const networks = Object.fromEntries(Object.entries(NetworkingConfig.EndpointsConfig)
        .map(([key, value]) => [key, { ...value, NetworkID: networkId }]));
      const role = Config.Labels["com.docker.compose.service"];
      const container = { Id, Name: "/" + name, Config, Image: targetId, State: stopped("created"),
        HostConfig, Mounts: structuredClone(services.get(role)?.Mounts ?? []), NetworkSettings: { Networks: networks, Ports: {} } };
      containers.set(Id, container);
      return json(res, { Id }, 201);
    }
    const [, kind, id, action] = path.split("/");
    if (kind === "exec") {
      const execution = executions.get(id);
      if (!execution) return json(res, {}, 404);
      if (action === "start") return res.end(multiplex(execution.output));
      return json(res, { ContainerID: execution.container.Id, Running: false, ExitCode: 0 });
    }
    const container = look(id);
    if (!container) return json(res, {}, 404);
    if (action === "json") return json(res, container);
    if (action === "stop") {
      if (container === app) assert.equal(controls.activeRequests, 0, "app stopped before drain");
      container.State = stopped("exited");
      return res.writeHead(204).end();
    }
    if (action === "start") {
      if (container.Config.Cmd[0] === "apply") {
        controls.migrationStart++;
        assert.equal(app.State.Running, false);
        assert.equal(cleanup.State.Running, false);
        assert.equal(controls.maintenance, true);
        const appliedMigrations = migrations.slice(controls.state.length).map(item => item.name);
        container.State = stopped("exited");
        if (controls.failMigration) container.State.ExitCode = 1;
        else {
          controls.state = structuredClone(migrations);
          container.logs = JSON.stringify({ version: release.version, appliedMigrations });
        }
      } else container.State = running();
      return res.writeHead(204).end();
    }
    if (action === "wait") return json(res, { StatusCode: container.State.ExitCode });
    if (action === "logs") return res.end(multiplex(container.logs ?? ""));
    if (action === "rename") {
      const name = requestUrl.searchParams.get("name");
      if (look(name)) return json(res, {}, 409);
      container.Name = "/" + name;
      return res.writeHead(204).end();
    }
    if (action === "exec") {
      assert.notEqual(container.State.Running, false, "Exec requires running container");
      let output;
      if (input.Cmd[0] === "pg_dump") {
        assert.equal(app.State.Running, false);
        assert.equal(cleanup.State.Running, false);
        output = "PGDMP-test-content";
      } else if (input.Cmd[0] === "df") {
        output = "Filesystem 1024-blocks Used Available Capacity Mounted on\nfixture 2000000 50000 "
          + controls.freeDatabaseKiB + " 4% /var/lib/postgresql/data";
      } else if (input.Cmd[0] === "psql") {
        const statement = input.Cmd.at(-1);
        output = statement.includes("pg_database_size") ? controls.size
          : statement.includes("to_regclass") ? "t" : JSON.stringify(controls.state);
      } else if (input.Cmd.at(-1) === "inventory") output = JSON.stringify([legacy]);
      else output = container.Image === previousId ? "0.1.5" : release.version;
      const Id = newId(allocation++);
      executions.set(Id, { container, output });
      return json(res, { Id }, 201);
    }
    if (req.method === "DELETE") {
      assert.equal(container.State.Running, false);
      assert.equal(requestUrl.searchParams.get("v"), "false");
      assert.equal(requestUrl.searchParams.get("force"), "false");
      containers.delete(container.Id);
      return res.writeHead(204).end();
    }
    res.writeHead(400).end();
  }

  const server = createServer((req, res) => handle(req, res).catch(() => res.writeHead(500).end()));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const docker = new DockerClient({ host: "127.0.0.1", port: server.address().port, timeout: 3000 });
  const activateManual = () => {
    const manual = structuredClone(worker);
    const spec = manualBackupSpec(worker);
    manual.Id = newId(203);
    manual.Name = "/" + manualBackupName(worker.Name.slice(1));
    manual.Config = { ...manual.Config, Hostname: manual.Id.slice(0, 12), Cmd: spec.Cmd };
    manual.HostConfig = spec.HostConfig;
    worker.State = stopped("exited");
    containers.set(manual.Id, manual);
    return manual;
  };
  const adapter = (workerHostname = worker.Config.Hostname, overrides = {}) => createEngine(config, { docker, workerHostname,
    drainTimeout: 300, appHealthTimeout: 100,
    async fetcher(url, options) {
      if (url === "http://app:3000/api/db/health") {
        const atName = look("fixture-app");
        return Response.json({ ok: atName?.Image === previousId || controls.appHealthy });
      }
      assert.equal(options.headers.authorization, "Bearer " + "e".repeat(64));
      if (url.endsWith("/maintenance")) {
        assert.deepEqual(JSON.parse(options.body), { enabled: true });
        if (!controls.maintenance) return Response.json({}, { status: 409 });
      }
      const state = {
        maintenance: controls.maintenance, uncertain: controls.uncertain, activeRequests: controls.activeRequests,
      };
      if (controls.activeRequests > 0 && url.endsWith("/drain")) controls.activeRequests--;
      return Response.json(state);
    },
    storeFactory() {
      return {
        bucket: "fixture",
        async *list() { yield { key: "a.bin", size: 5, etag: "fixture-etag" }; },
        async get() { return { body: Readable.from([await readFile(join(paths.objects, "a.bin"))]) }; },
        close() {},
      };
    },
    ...overrides,
  });
  return { adapter, root: paths, config, release, job, calls, controls, services, look, previous, target, activateManual, volumes };
}
