import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, mkdir, readdir, rm, unlink, writeFile } from "node:fs/promises";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { promisify } from "node:util";
import { atomicWriteJson, readJson } from "../updater/state.mjs";
import { createGateway } from "../updater/gateway.mjs";

const installationId = "10000000-0000-4000-8000-000000000001";
const id = "20000000-0000-4000-8000-000000000002";
const otherId = "30000000-0000-4000-8000-000000000003";
const controlSecret = "c".repeat(64);
const token = Buffer.alloc(32, 0x42).toString("base64url");
const expiresAt = "2026-11-30T00:00:00.000Z";
const initialTime = Date.parse("2026-11-29T00:00:00.000Z");
const statusPath = jobId => "/__enderchest/update-status/" + jobId;
const noticePath = "/__enderchest/update-notice";
const authorization = { authorization: "Bearer " + token };
const controlAuth = { authorization: "Bearer " + controlSecret };
const runFile = promisify(execFile);
const job = {
  id, phase: "drain", targetVersion: "1.2.3", trigger: "administrator",
  createdAt: "2026-11-29T00:00:00.000Z", updatedAt: "2026-11-29T00:01:00.000Z",
};

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}

async function collect(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks).toString();
}

function send(port, path, { method = "GET", headers, body } = {}) {
  return new Promise((resolve, reject) => {
    const outgoing = request({ hostname: "127.0.0.1", port, path, method, headers, agent: false });
    outgoing.on("error", reject);
    outgoing.on("response", async response => {
      try {
        const text = await collect(response);
        resolve({ status: response.statusCode, headers: response.headers, text,
          json: () => JSON.parse(text) });
      } catch (error) { reject(error); }
    });
    outgoing.end(body);
  });
}

async function eventually(check) {
  for (let i = 0; i < 100; i++) {
    if (await check()) return;
    await delay(20);
  }
  assert.fail("Condition did not become true");
}

async function fixture(t, backendHandler, { start = true, publicOrigin = null } = {}) {
  const root = await mkdtemp(join(tmpdir(), "enderchest-gateway-test-"));
  const statusRoot = join(root, "status");
  const stateRoot = join(root, "gateway");
  const backend = createServer(backendHandler);
  let gateway;
  t.after(async () => {
    const closedBackend = backend.listening ? new Promise(resolve => backend.close(resolve)) : null;
    backend.closeAllConnections();
    gateway?.closeAllConnections();
    gateway?.controlServer.closeAllConnections();
    await Promise.all([closedBackend, gateway?.closeGateway()]);
    await rm(root, { recursive: true, force: true });
  });
  await Promise.all([mkdir(statusRoot), mkdir(stateRoot)]);
  await Promise.all([
    atomicWriteJson(join(stateRoot, "pending-upstream.json"), { pending: false }),
    atomicWriteJson(join(stateRoot, "capability-clock.json"), { highWater: initialTime }),
  ]);
  const backendPort = await listen(backend);
  let now = initialTime;
  const options = {
    backend: "http://127.0.0.1:" + backendPort, statusRoot, stateRoot,
    installationId, publicOrigin, controlSecret,
  };
  const put = (file, value) => atomicWriteJson(join(statusRoot, file), value);
  const snapshot = (activeJob = null, history = []) => put("snapshot.json", {
    configured: true, installationId, currentVersion: "1.2.2", activeJob, history,
    backupDirectory: "/private/never-expose",
  });
  const notice = (maintenance, startsAt = null) => put("public-notice.json", { maintenance, startsAt });
  const auth = (grants = { [id]: [{ hash: createHash("sha256").update(token).digest("hex"), expiresAt }] }) =>
    put("status-auth.json", grants);
  const open = async () => {
    gateway = await createGateway({ ...options, clock: () => now });
    const [port, controlPort] = await Promise.all([listen(gateway), listen(gateway.controlServer)]);
    return {
      gateway, port, controlPort,
      drain: () => send(controlPort, "/drain", { headers: controlAuth }),
      maintenance: enabled => send(controlPort, "/maintenance", {
        method: "POST", headers: { ...controlAuth, "content-type": "application/json" },
        body: JSON.stringify({ enabled }),
      }),
    };
  };
  await Promise.all([snapshot(), notice(false), auth()]);
  return {
    ...start && await open(), open, options, backend, statusRoot, stateRoot, put,
    snapshot, notice, auth, setTime(value) { now = value; },
  };
}

test("the fixed backend sees the effective local or published origin and forwards cookies intact", async t => {
  const f = await fixture(t, (req, res) => {
    res.setHeader("set-cookie", ["one=1; Path=/; HttpOnly", "two=2; Path=/; Secure"]);
    res.setHeader("connection", "backend-private");
    res.setHeader("backend-private", "drop");
    res.end(JSON.stringify({ headers: req.headers, path: req.url }));
  }, { publicOrigin: "https://files.example.test" });

  for (const [host, proto] of [["localhost:" + f.port, "http"], ["files.example.test", "https"]]) {
    const response = await send(f.port, "/folders?filter=%2F", {
      headers: {
        host, cookie: "session=real", "x-forwarded-for": "203.0.113.7",
        "x-forwarded-host": "spoof.example", "x-forwarded-proto": "spoof",
        forwarded: "host=spoof.example", connection: "private-header", "private-header": "drop",
      },
    });
    assert.equal(response.status, 200);
    assert.deepEqual(response.headers["set-cookie"], ["one=1; Path=/; HttpOnly", "two=2; Path=/; Secure"]);
    assert.equal(response.headers["backend-private"], undefined);
    const { headers, path } = response.json();
    assert.equal(path, "/folders?filter=%2F");
    assert.equal(headers.cookie, "session=real");
    assert.equal(headers.host, host);
    assert.equal(headers["x-forwarded-host"], host);
    assert.equal(headers["x-forwarded-proto"], proto);
    assert.equal(headers["x-forwarded-port"], proto === "http" ? String(f.port) : "443");
    assert.equal(headers["x-forwarded-for"], "127.0.0.1");
    assert.equal(headers.forwarded, undefined);
    assert.equal(headers["private-header"], undefined);
  }
});

test("upload bytes reach the backend before EOF and downloads honor downstream backpressure", { timeout: 10_000 }, async t => {
  const firstUploadBytes = Promise.withResolvers();
  const sendDownload = Promise.withResolvers();
  const downloadBytes = 32 * 1024 * 1024;
  let sent = 0;
  const f = await fixture(t, async (req, res) => {
    if (req.method === "POST") {
      let body = "";
      for await (const chunk of req) {
        body += chunk;
        firstUploadBytes.resolve(body);
      }
      return res.end(body);
    }
    res.write("prefix");
    await sendDownload.promise;
    const chunk = Buffer.alloc(64 * 1024, 97);
    try {
      while (!res.destroyed && sent < downloadBytes) {
        sent += chunk.length;
        if (!res.write(chunk)) await once(res, "drain");
      }
      res.end();
    } finally {
      sendDownload.resolve();
    }
  });
  const upload = request({ hostname: "127.0.0.1", port: f.port, method: "POST", agent: false });
  upload.write("first");
  assert.equal(await firstUploadBytes.promise, "first");
  upload.end("second");
  assert.equal(await collect((await once(upload, "response"))[0]), "firstsecond");

  const download = request({ hostname: "127.0.0.1", port: f.port, agent: false });
  download.end();
  const [response] = await once(download, "response");
  const prefix = await new Promise(resolve => response.once("data", resolve));
  assert.equal(prefix.toString(), "prefix");
  response.pause();
  sendDownload.resolve();
  await eventually(() => sent > 0);
  await delay(50);
  try {
    assert.ok(sent < downloadBytes, "the gateway must not buffer the rest of the download");
  } finally {
    response.resume();
  }
  let received = 0;
  for await (const chunk of response) received += chunk.length;
  assert.equal(received, downloadBytes);
});

test("a chunked request body retains HTTP framing on methods without automatic chunking", async t => {
  const f = await fixture(t, async (req, res) => res.end(await collect(req)));
  const response = await send(f.port, "/echo", {
    headers: { "transfer-encoding": "chunked" }, body: "streamed bytes",
  });
  assert.equal(response.status, 200);
  assert.equal(response.text, "streamed bytes");
});

test("maintenance excludes new requests and waits for a disconnected writer's upstream response", { timeout: 10_000 }, async t => {
  const arrived = Promise.withResolvers();
  const finishWrite = Promise.withResolvers();
  let writes = 0;
  const f = await fixture(t, async (req, res) => {
    if (req.url === "/upload") {
      writes++;
      arrived.resolve(await collect(req));
      await finishWrite.promise;
    }
    res.end("app");
  });
  const upload = request({ hostname: "127.0.0.1", port: f.port, method: "POST", path: "/upload", agent: false });
  upload.on("error", () => {});
  upload.end("preserve this upload");
  try {
    assert.equal(await arrived.promise, "preserve this upload");
    const disconnected = once(upload, "close").catch(() => {});
    upload.destroy();
    await disconnected;
    await f.notice(true);
    const synchronized = await f.maintenance(true);
    assert.equal(synchronized.status, 200);
    assert.deepEqual(synchronized.json(), { maintenance: true, activeRequests: 1, uncertain: false });
    assert.equal((await send(f.port, "/upload", { method: "POST", body: "reject it" })).status, 503);
    assert.equal((await send(f.port, "/")).status, 503);
    assert.equal(writes, 1);
    assert.equal((await f.maintenance(false)).status, 409);
    assert.equal((await send(f.port, "/")).status, 503);
  } finally {
    finishWrite.resolve();
  }
  await eventually(async () => (await f.drain()).json().activeRequests === 0);
  assert.deepEqual((await f.drain()).json(), { maintenance: true, activeRequests: 0, uncertain: false });
  await f.snapshot({ ...job, phase: "resume" });
  await f.notice(false);
  assert.equal((await send(f.port, "/")).status, 503);
  await f.snapshot(null, [{ ...job, phase: "completed" }]);
  assert.equal((await send(f.port, "/")).text, "app");
});

test("canceling an incomplete client upload releases its upstream socket and leaves drain uncertain", async t => {
  const backendReceived = Promise.withResolvers();
  const backendAborted = Promise.withResolvers();
  const f = await fixture(t, req => {
    req.on("error", () => {});
    req.once("data", backendReceived.resolve);
    req.once("aborted", backendAborted.resolve);
  });
  const upload = request({
    hostname: "127.0.0.1", port: f.port, method: "POST", agent: false, headers: { "content-length": 1024 },
  });
  upload.on("error", () => {});
  upload.write("first");
  assert.equal((await backendReceived.promise).toString(), "first");
  upload.destroy();
  await backendAborted.promise;
  await f.notice(true);
  await eventually(async () => (await f.drain()).json().activeRequests === 0);
  assert.deepEqual((await f.drain()).json(), { maintenance: true, activeRequests: 0, uncertain: true });
});

test("a final backend response to a partially forwarded upload leaves durable uncertainty", { timeout: 10_000 }, async t => {
  const finishWork = Promise.withResolvers();
  let pendingWork = false;
  const f = await fixture(t, (req, res) => {
    req.on("error", () => {});
    req.once("data", async () => {
      pendingWork = true;
      res.end("early response");
      await finishWork.promise;
      pendingWork = false;
    });
  });
  const upload = request({
    hostname: "127.0.0.1", port: f.port, method: "POST", agent: false, headers: { "content-length": 100 },
  });
  upload.on("error", () => {});
  upload.write("first bytes only");
  try {
    assert.equal(await collect((await once(upload, "response"))[0]), "early response");
    await f.notice(true);
    await eventually(async () => (await f.drain()).json().activeRequests === 0);
    assert.equal(pendingWork, true);
    assert.deepEqual((await f.drain()).json(), { maintenance: true, activeRequests: 0, uncertain: true });
    upload.destroy();
    await f.gateway.closeGateway();
    const restarted = await f.open();
    assert.deepEqual((await restarted.drain()).json(), { maintenance: true, activeRequests: 0, uncertain: true });
  } finally {
    upload.destroy();
    finishWork.resolve();
  }
});

test("a disconnected reader does not leave its streamed backend operation stuck", async t => {
  const finish = Promise.withResolvers();
  const bodyFinished = Promise.withResolvers();
  const f = await fixture(t, async (_req, res) => {
    res.write("prefix");
    await finish.promise;
    res.end(Buffer.alloc(1024 * 1024), bodyFinished.resolve);
  });
  const download = request({ hostname: "127.0.0.1", port: f.port, agent: false });
  download.end();
  const [response] = await once(download, "response");
  try {
    assert.equal((await once(response, "data"))[0].toString(), "prefix");
    response.destroy();
    await f.notice(true);
    assert.equal((await f.drain()).json().activeRequests, 1);
  } finally {
    finish.resolve();
  }
  await bodyFinished.promise;
  await eventually(async () => (await f.drain()).json().activeRequests === 0);
  assert.equal((await f.drain()).json().uncertain, false);
});

test("an upstream disconnect after a write was accepted leaves drain uncertain", async t => {
  const f = await fixture(t, async (req, res) => {
    assert.equal(await collect(req), "pending effect");
    res.destroy();
  });
  assert.equal((await send(f.port, "/upload", { method: "POST", body: "pending effect" })).status, 502);
  await f.notice(true);
  await eventually(async () => (await f.drain()).json().activeRequests === 0);
  assert.deepEqual((await f.drain()).json(), { maintenance: true, activeRequests: 0, uncertain: true });
});

test("a process restart mid-POST preserves uncertainty while the backend is still working", { timeout: 10_000 }, async t => {
  const backendWorking = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const completed = Promise.withResolvers();
  const f = await fixture(t, async (req, res) => {
    backendWorking.resolve(await collect(req));
    await finish.promise;
    completed.resolve();
    res.end("late response");
  }, { start: false });
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { once } from "node:events";
    import { createGateway } from "./updater/gateway.mjs";
    const gateway = await createGateway(JSON.parse(process.argv[1]));
    gateway.listen(0, "127.0.0.1");
    await once(gateway, "listening");
    console.log(gateway.address().port);
  `, JSON.stringify(f.options)], {
    cwd: new URL("..", import.meta.url), stdio: ["ignore", "pipe", "inherit"],
  });
  const childExit = once(child, "exit");
  try {
    const port = Number(String((await once(child.stdout, "data"))[0]).trim());
    const upload = send(port, "/upload", { method: "POST", body: "still working" });
    upload.catch(() => {});
    assert.equal(await backendWorking.promise, "still working");
    child.kill("SIGKILL");
    assert.deepEqual(await childExit, [null, "SIGKILL"]);
    await assert.rejects(upload, { code: "ECONNRESET" });
    await f.notice(true);
    const restarted = await f.open();
    assert.deepEqual((await restarted.drain()).json(), { maintenance: true, activeRequests: 0, uncertain: true });
  } finally {
    child.kill("SIGKILL");
    finish.resolve();
  }
  await completed.promise;
});

test("a missing upstream marker in an initialized gateway fails drain closed after restart", async t => {
  const f = await fixture(t, (_req, res) => res.end("app"));
  await f.gateway.closeGateway();
  await unlink(join(f.stateRoot, "pending-upstream.json"));
  await f.notice(true);
  await f.snapshot(job);
  const restarted = await f.open();
  assert.deepEqual((await restarted.drain()).json(), { maintenance: true, activeRequests: 0, uncertain: true });
  assert.equal((await send(restarted.port, statusPath(id), { headers: authorization })).status, 200);
});

test("losing both private state files cannot erase uncertainty or revive an expired capability", async t => {
  const f = await fixture(t, async (req, res) => {
    await collect(req);
    res.destroy();
  });
  await f.snapshot({ ...job, phase: "pull" });
  const status = port => send(port, statusPath(id), { headers: authorization });
  assert.equal((await status(f.port)).status, 200);
  f.setTime(Date.parse(expiresAt));
  assert.equal((await status(f.port)).status, 401);
  assert.equal((await send(f.port, "/upload", { method: "POST", body: "uncertain effect" })).status, 502);
  await f.notice(true);
  await eventually(async () => (await f.drain()).json().activeRequests === 0);
  assert.equal((await f.drain()).json().uncertain, true);
  await f.gateway.closeGateway();
  await Promise.all(["pending-upstream.json", "capability-clock.json"].map(name => unlink(join(f.stateRoot, name))));
  f.setTime(initialTime);
  const restarted = await f.open();
  assert.deepEqual({
    capability: (await status(restarted.port)).status,
    drain: (await restarted.drain()).json(),
    files: await readdir(f.stateRoot),
  }, {
    capability: 503,
    drain: { maintenance: true, activeRequests: 0, uncertain: true },
    files: [],
  });
  assert.deepEqual((await send(restarted.port, noticePath)).json(), { maintenance: true, startsAt: null });
});

test("the explicit bootstrap initializes an empty volume and refuses existing or partial state", async t => {
  const root = await mkdtemp(join(tmpdir(), "enderchest-gateway-bootstrap-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const initialize = () => runFile(process.execPath, ["updater/gateway.mjs", "--initialize-state"], {
    cwd: new URL("..", import.meta.url),
    env: {
      ...process.env,
      ENDER_UPDATE_GATEWAY_STATE_ROOT: root,
      ENDER_UPDATE_CONTROL_SECRET_FILE: join(root, "absent-secret"),
    },
  });
  await initialize();
  const pendingPath = join(root, "pending-upstream.json");
  const clockPath = join(root, "capability-clock.json");
  assert.deepEqual(await readJson(pendingPath, 1024), { pending: false });
  const clock = await readJson(clockPath, 1024);
  assert.ok(Number.isSafeInteger(clock.highWater));
  await atomicWriteJson(pendingPath, { pending: true });
  await assert.rejects(initialize);
  assert.deepEqual(await readJson(pendingPath, 1024), { pending: true });
  assert.deepEqual(await readJson(clockPath, 1024), clock);
  await unlink(pendingPath);
  await assert.rejects(initialize);
  assert.deepEqual(await readdir(root), ["capability-clock.json"]);
  assert.deepEqual(await readJson(clockPath, 1024), clock);
});

test("the generic notice and capability-protected job status work while the app is down", async t => {
  const f = await fixture(t, (_req, res) => res.end("app"));
  await new Promise(resolve => f.backend.close(resolve));
  assert.equal((await send(f.port, "/")).status, 502);
  await f.snapshot({
    ...job, deadline: "2026-12-04T00:00:00.000Z",
    actorUserId: installationId, backup: "private", statusTokenHash: "secret", message: "private log",
  }, [{ ...job, id: otherId, phase: "failed" }]);
  await f.notice(true);
  assert.deepEqual((await send(f.port, noticePath)).json(), { maintenance: true, startsAt: null });
  const rejected = await send(f.port, "/private", { headers: { accept: "text/html" } });
  assert.equal(rejected.status, 503);
  assert.match(rejected.headers["content-type"], /^text\/html/);
  assert.doesNotMatch(rejected.text, /private|1\.2\.3|authorization|snapshot/i);
  assert.equal((await f.drain()).json().uncertain, false);
  const allowed = await send(f.port, statusPath(id), { headers: authorization });
  assert.equal(allowed.status, 200);
  assert.equal(allowed.headers["cache-control"], "no-store");
  assert.deepEqual(allowed.json(), { ...job, deadline: "2026-12-04T00:00:00.000Z" });

  for (const [path, headers] of [
    [statusPath(id), {}],
    [statusPath(id), { authorization: "Bearer invalid" }],
    [statusPath(id) + "?token=" + token, {}],
    [statusPath(otherId), authorization],
  ]) {
    const denied = await send(f.port, path, { headers });
    assert.equal(denied.status, 401);
    assert.doesNotMatch(denied.text, /private|1\.2\.3|statusToken|snapshot/i);
  }
});

test("observed capability expiry survives rollback and restart while controller grants remain unchanged", async t => {
  const f = await fixture(t, (_req, res) => res.end("app"));
  await f.snapshot(job);
  assert.equal((await send(f.port, statusPath(id), { headers: authorization })).status, 200);
  f.setTime(Date.parse(expiresAt));
  assert.equal((await send(f.port, statusPath(id), { headers: authorization })).status, 401);
  f.setTime(initialTime);
  assert.equal((await send(f.port, statusPath(id), { headers: authorization })).status, 401);
  await f.gateway.closeGateway();
  const restarted = await f.open();
  assert.equal((await send(restarted.port, statusPath(id), { headers: authorization })).status, 401);
});

test("capability revocation is immediate and corrupt expiry storage fails closed independently", async t => {
  const f = await fixture(t, (_req, res) => res.end("app"));
  await f.snapshot(null, [{ ...job, phase: "completed" }]);
  const status = () => send(f.port, statusPath(id), { headers: authorization });
  assert.equal((await status()).status, 200);
  await f.auth({});
  assert.equal((await status()).status, 401);
  await f.auth();
  assert.equal((await status()).status, 200);
  await writeFile(join(f.stateRoot, "capability-clock.json"), "{");
  assert.equal((await status()).status, 503);
  assert.deepEqual((await send(f.port, noticePath)).json(), { maintenance: false, startsAt: null });
  assert.equal((await send(f.port, "/")).text, "app");
});

test("missing or malformed durable maintenance state closes the gateway", async t => {
  const f = await fixture(t, (_req, res) => res.end("app"));
  const startsAt = "2026-11-29T00:05:00.000Z";
  await f.snapshot({ ...job, phase: "warning", trigger: "deadline", warningUntil: startsAt });
  await f.notice(false, startsAt);
  assert.deepEqual((await send(f.port, noticePath)).json(), { maintenance: false, startsAt });
  assert.equal((await send(f.port, "/")).text, "app");
  for (const corrupt of [
    () => unlink(join(f.statusRoot, "public-notice.json")),
    () => f.put("public-notice.json", { maintenance: false, startsAt: "/private" }),
    async () => {
      await f.notice(false);
      await f.put("snapshot.json", { configured: true, installationId: otherId, activeJob: null });
    },
  ]) {
    await corrupt();
    assert.equal((await send(f.port, "/mutation", { method: "POST" })).status, 503);
    assert.deepEqual((await send(f.port, noticePath)).json(), { maintenance: true, startsAt: null });
  }
});

test("private control cannot acknowledge a closed gate inferred from a missing or corrupt notice", async t => {
  const f = await fixture(t, (_req, res) => res.end("app"));
  for (const corrupt of [
    () => unlink(join(f.statusRoot, "public-notice.json")),
    () => writeFile(join(f.statusRoot, "public-notice.json"), "{"),
    () => f.put("public-notice.json", { maintenance: true, startsAt: "invalid" }),
  ]) {
    await corrupt();
    const response = await f.maintenance(true);
    assert.deepEqual([response.status, response.json(), (await f.drain()).json()], [
      409,
      { maintenance: true, activeRequests: 0, uncertain: true },
      { maintenance: true, activeRequests: 0, uncertain: true },
    ]);
    assert.deepEqual((await send(f.port, noticePath)).json(), { maintenance: true, startsAt: null });
    assert.equal((await send(f.port, "/")).status, 503);
  }
  await f.notice(true);
  const confirmed = await f.maintenance(true);
  assert.equal(confirmed.status, 200);
  assert.deepEqual(confirmed.json(), { maintenance: true, activeRequests: 0, uncertain: false });
  await f.notice(false);
  assert.equal((await send(f.port, "/")).text, "app");
});

test("control is private and authenticated, and the public server rejects proxy-form targets", async t => {
  let forwarded = 0;
  const f = await fixture(t, (_req, res) => { forwarded++; res.end("app"); });
  assert.equal((await send(f.controlPort, "/drain")).status, 401);
  assert.equal((await send(f.controlPort, "/drain", { headers: { authorization } })).status, 401);
  assert.equal((await send(f.controlPort, "/elsewhere", { headers: controlAuth })).status, 404);
  assert.equal((await send(f.port, "/drain", { headers: controlAuth })).status, 404);
  assert.equal((await send(f.port, "/maintenance", { method: "POST", headers: controlAuth })).status, 404);
  assert.equal((await send(f.port, "/__enderchest/status-auth.json")).status, 404);
  assert.equal((await send(f.port, "http://127.0.0.1:" + f.controlPort + "/drain",
    { headers: controlAuth })).status, 400);
  assert.equal((await send(f.port, "//127.0.0.1:" + f.controlPort + "/drain",
    { headers: controlAuth })).status, 400);
  assert.equal(forwarded, 0);
});

test("maintenance advertises a same-origin read-only browser asset without putting job data in HTML", async t => {
  const f = await fixture(t, (_req, res) => res.end("app"));
  await Promise.all([f.snapshot(job), f.notice(true)]);
  const page = await send(f.port, "/admin", { headers: { accept: "text/html" } });
  assert.equal(page.status, 503);
  const script = /<script type="module" src="([^"]+)"><\/script>/.exec(page.text)?.[1];
  assert.equal(script, "/__enderchest/update-progress.js");
  assert.match(page.headers["content-security-policy"], /default-src 'none'.*script-src 'self'.*connect-src 'self'/);
  assert.doesNotMatch(page.text, new RegExp([token, job.id, job.targetVersion].join("|")));
  const asset = await send(f.port, script);
  assert.equal(asset.status, 200);
  assert.match(asset.headers["content-type"], /^text\/javascript/);
  assert.equal(asset.headers["cache-control"], "no-store");
  assert.doesNotMatch(asset.text, new RegExp([token, job.id].join("|")));
  assert.equal((await send(f.port, script, { method: "POST" })).status, 404);
});
