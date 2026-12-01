import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readdir, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadRoute } from "./helpers/route.mjs";
import * as state from "../updater/state.mjs";
import * as status from "../updater/public-status.mjs";
import * as releases from "../updater/releases.mjs";
import * as policy from "../updater/policy.mjs";

const routeFile = "app/api/admin/updates/route.ts";
const installationId = "10000000-0000-4000-8000-000000000001";
const userId = "20000000-0000-4000-8000-000000000002";
const sessionId = "30000000-0000-4000-8000-000000000003";
const token = Buffer.alloc(32, 5).toString("base64url");
const hash = value => createHash("sha256").update(value).digest("hex");
const version = "0.1.6";
const appVersion = JSON.parse(await readFile("package.json")).version;
const request = (body, { session = true, csrf = "fixture", capability = token } = {}) => new Request(
  "http://localhost/api/admin/updates",
  body === undefined ? {} : {
    method: "POST", body: typeof body === "string" ? body : JSON.stringify(body),
    headers: {
      "content-type": "application/json",
      ...(session && { cookie: `session=${sessionId}; csrf=fixture` }),
      ...(csrf && { "x-csrf-token": csrf }),
      ...(capability && { authorization: `Bearer ${capability}` }),
    },
  }
);
const job = (fields = {}) => ({
  id: randomUUID(), targetVersion: version, trigger: "administrator", phase: "preflight",
  createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), ...fields,
});
const install = (jobId = randomUUID(), targetVersion = version) => ({ command: "install", jobId, targetVersion });

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "ender-admin-updates-"));
  const [queue, statusRoot] = ["requests", "status"].map(directory => join(root, directory));
  await Promise.all([mkdir(queue), mkdir(statusRoot)]);
  t.after(() => rm(root, { recursive: true, force: true }));
  const heartbeat = (seenAt = new Date().toISOString(), uuid = installationId) =>
    writeFile(join(statusRoot, "worker-health.json"), JSON.stringify({ installationId: uuid, seenAt }));
  const release = {
    version, notes: "Signed release notes",
    publishedAt: new Date(Date.now() - 86_400_000).toISOString(),
    deadline: new Date(Date.now() + 6 * 86_400_000).toISOString(),
  };
  const snapshot = fields => writeFile(join(statusRoot, "snapshot.json"), JSON.stringify({
    configured: true, installationId, currentVersion: appVersion,
    checkedAt: new Date().toISOString(), lastCheckError: null, availableRelease: release,
    latestRelease: { version, notes: release.notes, publishedAt: release.publishedAt, compatibility: "compatible" },
    automaticRelease: { version, deadline: release.deadline },
    backupDirectory: "C:\\Backups", activeJob: null, history: [], ...fields,
  }));
  await Promise.all([snapshot(), heartbeat()]);
  return {
    queue, snapshot, heartbeat,
    receipt: (action, capability = token, actor = userId) => writeFile(join(statusRoot, "request-receipts.json"), JSON.stringify({
      installationId,
      receipts: { [action.jobId]: hash(JSON.stringify([action.command, action.jobId, actor,
        action.targetVersion ?? action.targetJobId ?? null, capability ? hash(capability) : null])) },
    })),
    eraseHeartbeat: () => unlink(join(statusRoot, "worker-health.json")),
    read: async id => JSON.parse(await readFile(join(queue, id + ".json"), "utf8")),
    route({ signedIn = true, active = true, admin = true, installed = true, queueState = {} } = {}) {
      const sql = {
        query: async (statement, params) => {
          if (statement.includes("DELETE FROM sessions")) return [];
          if (statement.includes("FROM sessions")) {
            assert.deepEqual(Array.from(params), [sessionId]);
            return active ? [{ user_id: userId }] : [];
          }
          assert.match(statement, /FROM users\s+WHERE id = \$1 AND status = 'active'/);
          assert.deepEqual(Array.from(params), [userId]);
          return active ? [{ is_admin: admin }] : [];
        },
      };
      const session = loadRoute("app/lib/auth/session.ts", {
        "@/app/lib/db": sql,
        "next/headers": { cookies: async () => ({ get: () => signedIn ? { value: sessionId } : undefined }) },
      });
      const http = loadRoute("app/lib/http/request.ts", {});
      const cookies = loadRoute("app/lib/auth/cookies.ts", { "@/app/lib/auth/session": session });
      const csrf = loadRoute("app/lib/auth/csrf.ts", {
        "@/app/lib/auth/cookies": cookies,
        "@/app/lib/http/request": http,
      });
      const updates = loadRoute("app/lib/updates.ts", {
        "server-only": {},
        "node:path": { join: (directory, ...segments) => join(directory === "/var/lib/enderchest" ? root : directory, ...segments) },
        "@/package.json": { default: { version: appVersion } },
        "node:process": { env: installed ? { ENDER_UPDATE_INSTALLATION_ID: installationId } : {} },
        "@/updater/state.mjs": { ...state, ...queueState },
        "@/updater/public-status.mjs": status,
        "@/updater/releases.mjs": releases,
        "@/updater/policy.mjs": policy,
      });
      return loadRoute(routeFile, {
        "@/app/lib/updates": updates,
        "@/app/lib/auth/session": session,
        "@/app/lib/auth/csrf": csrf,
        "@/app/lib/http/request": http,
        "@/app/lib/db": sql,
        "@/app/lib/http/logging": loadRoute("app/lib/http/logging.ts", {}),
      });
    },
  };
}

test("Updates GET and POST require an active administrator session and POST requires CSRF", async t => {
  const f = await fixture(t);
  for (const [account, code] of [
    [{ signedIn: false }, 401], [{ active: false }, 401], [{ admin: false }, 403],
  ]) {
    const route = f.route(account);
    assert.equal((await route.GET(request())).status, code);
    assert.equal((await route.POST(request(install(), { session: account.signedIn !== false }))).status, code);
  }
  for (const csrf of [null, "wrong"]) {
    assert.equal((await f.route().POST(request(install(), { csrf }))).status, 403);
  }
  assert.deepEqual(await readdir(f.queue), []);
});

test("updates API rejects unknown request fields and invalid versions, capabilities and IDs", async t => {
  const f = await fixture(t);
  const route = f.route();
  for (const body of [
    "[", "[]", { command: "rollback", jobId: randomUUID() },
    { ...install(), image: "example.invalid" }, { ...install(), backupDirectory: "/also-invalid" },
    { ...install(), statusTokenHash: "b".repeat(64) }, { ...install(), actorUserId: userId },
    install("../other"), install(randomUUID(), "0.1.6-beta"),
    { command: "watch", jobId: randomUUID(), targetJobId: "foo" },
    { command: "check", jobId: randomUUID(), targetVersion: version },
  ]) assert.equal((await route.POST(request(body))).status, 400, JSON.stringify(body));
  for (const capability of [null, "a".repeat(43), "foo"]) {
    assert.equal((await route.POST(request(install(), { capability }))).status, 400);
  }
  const oversized = await route.POST(request({ ...install(), targetVersion: "1".repeat(1500) + ".1.6" }));
  assert.equal(oversized.status, 400);
  assert.match((await oversized.json()).error, /body too large/i);
  assert.deepEqual(await readdir(f.queue), []);
});

test("missing bootstrap and unavailable or stale heartbeats preserve the running version and block queue writes", async t => {
  const f = await fixture(t);
  const route = f.route();
  const legacy = await f.route({ installed: false }).GET(request());
  assert.equal(legacy.status, 200);
  const legacyBody = await legacy.json();
  assert.equal(legacyBody.availability, "bootstrap-required");
  assert.equal(legacyBody.currentVersion, appVersion);
  assert.match(legacyBody.message, /manual bootstrap/i);
  const previous = job({ phase: "completed" });
  await f.snapshot({ history: [previous] });
  for (const stale of [
    () => f.heartbeat(new Date(Date.now() - 91_000).toISOString()),
    () => f.heartbeat("bad"), () => f.heartbeat(undefined, randomUUID()), () => f.eraseHeartbeat(),
  ]) {
    await stale();
    const response = await route.GET(request());
    assert.match(response.headers.get("cache-control"), /no-store/);
    const body = await response.json();
    assert.equal(body.currentVersion, appVersion);
    assert.equal(body.availability, "worker-unavailable");
    assert.equal(body.history[0]?.id, previous.id);
    assert.equal((await route.POST(request(install()))).status, 503);
  }
  assert.deepEqual(await readdir(f.queue), []);
});

test("only sanitized signed-release and public job data leave the status directory", async t => {
  const f = await fixture(t);
  const activeJob = job({ message: "PRIVATE_MESSAGE", statusTokenHash: hash(token), actorUserId: userId });
  await f.snapshot({ activeJob, statusTokenHash: hash(token), requestReceipts: { [activeJob.id]: "fixture-private-receipt" },
    journal: "/private/journal" });
  const response = await f.route().GET(request());
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.availability, "ready");
  assert.equal(body.catalogStatus, "checked");
  assert.equal(body.latestRelease.compatibility, "compatible");
  assert.equal(body.availableRelease.version, version);
  assert.equal(body.backupDirectory, "C:\\Backups");
  assert.equal(body.activeJob.id, activeJob.id);
  assert.doesNotMatch(JSON.stringify(body), new RegExp([`actorUserId`, hash(token), token, "PRIVATE_MESSAGE",
    "fixture-private-receipt", "/private/journal"].join("|")));
});

test("unchecked, expired, failed and incomplete catalog checks cannot approve a release", async t => {
  const f = await fixture(t);
  const route = f.route();
  for (const [fields, expected] of [
    [{ checkedAt: null }, "unchecked"],
    [{ checkedAt: new Date(Date.now() - 26 * 3_600_000).toISOString() }, "stale"],
    [{ lastCheckError: "The signed release catalog could not be verified." }, "failed"],
    [{ latestRelease: undefined }, "unknown"],
  ]) {
    await f.snapshot(fields);
    assert.equal((await (await route.GET(request())).json()).catalogStatus, expected);
    assert.equal((await route.POST(request(install()))).status, 409);
  }
  const checkId = randomUUID();
  assert.equal((await route.POST(request({ command: "check", jobId: checkId }, { capability: null }))).status, 202);
  assert.equal((await f.read(checkId)).command, "check");
});

test("an exact compatible version is queued once and a conflicting reuse cannot replace its hash", async t => {
  const f = await fixture(t);
  const route = f.route();
  const action = install();
  { const response = await route.POST(request(install(randomUUID(), "0.1.7"))); assert.equal(response.status, 409, await response.text()); }
  const responses = await Promise.all([route.POST(request(action)), route.POST(request(action))]);
  assert.deepEqual(responses.map(response => response.status), [202, 202]);
  for (const response of responses) assert.deepEqual(await response.json(), { jobId: action.jobId });
  const duplicate = await route.POST(request(action, { capability: Buffer.alloc(32, 7).toString("base64url") }));
  assert.equal(duplicate.status, 409);
  assert.equal((await duplicate.json()).code, "request-rejected");
  const queued = await f.read(action.jobId);
  assert.deepEqual(queued, { ...action, actorUserId: userId, requestedAt: queued.requestedAt, statusTokenHash: hash(token) });
  assert.ok(Number.isFinite(Date.parse(queued.requestedAt)));
  assert.equal(await readFile(join(f.queue, action.jobId + ".json"), "utf8").then(bytes => bytes.includes(token)), false);
  assert.deepEqual(await readdir(f.queue), [action.jobId + ".json"]);

  await f.snapshot({ activeJob: job({ id: action.jobId }) });
  await unlink(join(f.queue, action.jobId + ".json"));
  await f.receipt(action);
  const processed = await route.POST(request(action));
  assert.equal(processed.status, 409);
  assert.equal((await processed.json()).code, "request-processed");
  assert.deepEqual(await readdir(f.queue), []);
});

test("consumed approval evidence binds its bearer and actor while a legacy job stays unconfirmed", async t => {
  const f = await fixture(t);
  const route = f.route();
  const action = install();
  await f.snapshot({ activeJob: job({ id: action.jobId }) });
  const unsupported = await route.POST(request(action));
  assert.equal(unsupported.status, 409);
  assert.equal((await unsupported.json()).code, "request-status-unknown");
  await f.receipt(action);
  const wrongBearer = await route.POST(request(action, { capability: Buffer.alloc(32, 7).toString("base64url") }));
  assert.equal(wrongBearer.status, 409);
  assert.equal((await wrongBearer.json()).code, "request-identity-conflict");
  await f.receipt(action, token, randomUUID());
  const wrongActor = await route.POST(request(action));
  assert.equal(wrongActor.status, 409);
  assert.equal((await wrongActor.json()).code, "request-identity-conflict");
  assert.deepEqual(await readdir(f.queue), []);
});

test("the exact queued approval is acknowledged even when a competing job appears and readiness changes", async t => {
  const f = await fixture(t);
  const route = f.route();
  const action = install();
  assert.equal((await route.POST(request(action))).status, 202);
  const original = await f.read(action.jobId);
  await f.snapshot({ activeJob: job(), availableRelease: null });
  const queued = await route.POST(request(action));
  assert.equal(queued.status, 202);
  assert.deepEqual(await queued.json(), { jobId: action.jobId });
  await f.eraseHeartbeat();
  assert.equal((await route.POST(request(action))).status, 202);
  assert.deepEqual(await f.read(action.jobId), original);
  assert.deepEqual(await readdir(f.queue), [action.jobId + ".json"]);
});

test("a consumed conflicting identity wins over a later linked request and its exact retry", async t => {
  const f = await fixture(t);
  const action = install();
  const otherBearer = Buffer.alloc(32, 7).toString("base64url");
  let resume, entered;
  const paused = new Promise(resolve => { resume = resolve; });
  const publishing = new Promise(resolve => { entered = resolve; });
  const late = f.route({ queueState: { enqueueRequest: async (directory, entry) => {
    entered();
    await paused;
    return state.enqueueRequest(directory, entry);
  } } }).POST(request(action));
  await publishing;
  try {
    assert.equal((await f.route().POST(request(action, { capability: otherBearer }))).status, 202);
    await f.receipt(action, otherBearer);
    await unlink(join(f.queue, action.jobId + ".json"));
  } finally {
    resume();
  }
  const lateReply = await late;
  assert.equal(lateReply.status, 409);
  assert.equal((await lateReply.json()).code, "request-identity-conflict");
  assert.equal((await f.read(action.jobId)).statusTokenHash, hash(token));
  const retry = await f.route().POST(request(action));
  assert.equal(retry.status, 409);
  assert.equal((await retry.json()).code, "request-identity-conflict");
});

test("a matching queue read rechecks receipts before returning its acknowledgment", async t => {
  const f = await fixture(t);
  const action = install();
  assert.equal((await f.route().POST(request(action))).status, 202);
  const route = f.route({ queueState: { syncDirectory: async directory => {
    await state.syncDirectory(directory);
    await f.receipt(action, Buffer.alloc(32, 7).toString("base64url"));
  } } });
  const reply = await route.POST(request(action));
  assert.equal(reply.status, 409);
  assert.equal((await reply.json()).code, "request-identity-conflict");
});

test("a missing queue directory reports definite rejection before publication", async t => {
  const f = await fixture(t);
  await rm(f.queue, { recursive: true });
  const reply = await f.route().POST(request(install()));
  assert.equal(reply.status, 503);
  assert.equal((await reply.json()).code, "request-rejected");
});

test("an active competing job, a changed target, and an absent watch target are definitive conflicts", async t => {
  const f = await fixture(t);
  const route = f.route();
  const actions = [install(randomUUID(), "0.1.7"),
    { command: "watch", jobId: randomUUID(), targetJobId: randomUUID() }];
  for (const action of actions) {
    const reply = await route.POST(request(action));
    assert.equal(reply.status, 409);
    assert.equal((await reply.json()).code, "request-rejected");
  }
  const activeJob = job();
  await f.snapshot({ activeJob });
  for (const action of [install(), install(activeJob.id, "0.1.7")]) {
    const reply = await route.POST(request(action));
    assert.equal(reply.status, 409);
    assert.equal((await reply.json()).code, "request-rejected");
  }
  assert.deepEqual(await readdir(f.queue), []);
});

test("the admin snapshot preserves the configured host zone and signed history deadline", async t => {
  const f = await fixture(t);
  const route = f.route();
  const prior = job({ phase: "completed", deadline: "2026-11-29T18:20:00.000Z" });
  const unknown = job({ phase: "failed", targetVersion: "9.2.3" });
  await f.snapshot({ history: [prior, unknown], timeZone: "America/New_York" });
  let body = await (await route.GET(request())).json();
  assert.equal(body.timeZone, "America/New_York");
  assert.equal(body.history[0].deadline, prior.deadline);
  assert.equal(body.history[0].createdAt, prior.createdAt);
  assert.equal(Object.hasOwn(body.history[1], "deadline"), false);
  await f.snapshot({ history: [prior] });
  body = await (await route.GET(request())).json();
  assert.equal(body.timeZone, "UTC");
});

test("active administrator can queue a separate watch grant for an existing automatic job", async t => {
  const f = await fixture(t);
  const route = f.route();
  const activeJob = job({ trigger: "deadline", phase: "warning", warningUntil: new Date(Date.now() + 300_000).toISOString() });
  await f.snapshot({ activeJob });
  const watch = { command: "watch", jobId: randomUUID(), targetJobId: activeJob.id };
  assert.equal((await route.POST(request({ ...watch, targetJobId: randomUUID() }))).status, 409);
  assert.equal((await route.POST(request(watch))).status, 202);
  const queued = await f.read(watch.jobId);
  assert.deepEqual(queued, { ...watch, actorUserId: userId, requestedAt: queued.requestedAt, statusTokenHash: hash(token) });
});
