import assert from "node:assert/strict";
import test, { before, beforeEach, after } from "node:test";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdirSync, unlinkSync } from "node:fs";
import path from "node:path";
import { isolatedDatabase, createUser } from "./helpers/database.mjs";
import { loadRoute } from "./helpers/route.mjs";
import storageModule from "../app/lib/storage/s3.ts";

let database, pool;
const originalStorage = { ...storageModule.objectStorage };
before(async () => { database = await isolatedDatabase(); pool = database.pool; global.__pgPool = pool; });
beforeEach(async () => {
  await pool.query("TRUNCATE users CASCADE");
  if ((await pool.query("SELECT to_regclass('object_deletions') AS name")).rows[0].name) await pool.query("TRUNCATE object_deletions");
  Object.assign(storageModule.objectStorage, originalStorage);
});
after(async () => { Object.assign(storageModule.objectStorage, originalStorage); await database?.close(); });

function route(file, actor, slowTree = false, failCommitResponse = false) {
  const query = async (sql, args) => {
    const result = await pool.query(sql, args);
    if (slowTree && sql.startsWith("WITH RECURSIVE tree")) await new Promise(resolve => setTimeout(resolve, 150));
    return result;
  };
  return loadRoute(file, {
    "@/app/lib/db/pool": { pool: { query, async connect() {
      const client = await pool.connect();
      return { release: () => client.release(), async query(sql, args) {
        const result = await client.query(sql, args);
        if (failCommitResponse && sql === "COMMIT") { failCommitResponse = false; throw new Error("Injected lost COMMIT response"); }
        return result;
      } };
    } } },
    "@/app/lib/db": { query: async (sql, args) => (await query(sql, args)).rows },
    "@/app/lib/auth/session": { getSessionUser: async () => actor },
    "@/app/lib/auth/csrf": { requireCsrf: () => null },
    "@/app/lib/storage/s3": storageModule,
  });
}
async function folder(user, name) {
  const id = randomUUID();
  await pool.query("INSERT INTO folders(id,owner_id,parent_id,name) VALUES ($1,$2,$3,$4)", [id, user.id, user.root, name]);
  return id;
}
async function file(user, folderId, name, deleted = false) {
  const id = randomUUID(), key = `${user.id}/${id}`;
  await pool.query("INSERT INTO files(id,owner_id,folder_id,name,object_key,size_bytes,mime_type,deleted_at) VALUES ($1,$2,$3,$4,$5,8,'text/plain',$6)", [id, user.id, folderId, name, key, deleted ? new Date(0) : null]);
  return { id, key };
}
const jsonRequest = (method, data) => new Request("http://localhost/test", { method, headers: { "content-type": "application/json" }, body: JSON.stringify(data) });
const context = id => ({ params: Promise.resolve({ id }) });

test("accounting migration raises allocation atomically when retained trash exceeds it", async () => {
  const user = await createUser(pool, { allocation: 10 });
  await file(user, user.root, "active.txt"); await file(user, user.root, "trashed.txt", true);
  await pool.query("UPDATE quotas SET used_bytes=8 WHERE user_id=$1", [user.id]);
  await pool.query(readFileSync("migrations/008_storage_accounting.sql", "utf8"));
  const quota = (await pool.query("SELECT allocated_bytes,used_bytes FROM quotas WHERE user_id=$1", [user.id])).rows[0];
  assert.equal(quota.used_bytes, "16"); assert.equal(quota.allocated_bytes, "16");
});

test("cleanup commits logical deletion and retries failed object removal durably", async () => {
  const user = await createUser(pool), a = await file(user, user.root, "a", true), b = await file(user, user.root, "b", true);
  await pool.query("UPDATE quotas SET used_bytes=16 WHERE user_id=$1", [user.id]);
  const objects = new Set([a.key, b.key]); let fail = true;
  storageModule.objectStorage.removeObject = async key => { if (key === b.key && fail) throw new Error("Injected S3 outage"); objects.delete(key); };
  const cleanup = route("app/api/maintenance/cleanup/route.ts", user.id);
  const previous = process.env.MAINTENANCE_TOKEN; process.env.MAINTENANCE_TOKEN = "m".repeat(32);
  const request = () => new Request("http://localhost/cleanup", { method: "POST", headers: { authorization: `Bearer ${"m".repeat(32)}` } });
  try {
    assert.equal((await cleanup.POST(request())).status, 200);
    assert.equal((await pool.query("SELECT * FROM files")).rowCount, 0);
    assert.equal((await pool.query("SELECT used_bytes FROM quotas WHERE user_id=$1", [user.id])).rows[0].used_bytes, "0");
    assert.deepEqual([...objects], [b.key]);
    assert.deepEqual((await pool.query("SELECT object_key FROM object_deletions")).rows.map(row => row.object_key), [b.key]);
    fail = false;
    assert.equal((await cleanup.POST(request())).status, 200);
    assert.equal(objects.size, 0); assert.equal((await pool.query("SELECT * FROM object_deletions")).rowCount, 0);
  } finally { if (previous === undefined) delete process.env.MAINTENANCE_TOKEN; else process.env.MAINTENANCE_TOKEN = previous; }
});

test("opposite concurrent folder moves cannot create a cycle", async () => {
  const user = await createUser(pool), a = await folder(user, "a"), b = await folder(user, "b");
  const folders = route("app/api/folders/[id]/route.ts", user.id, true);
  const responses = await Promise.all([
    folders.PATCH(jsonRequest("PATCH", { parentId: b }), context(a)),
    folders.PATCH(jsonRequest("PATCH", { parentId: a }), context(b)),
  ]);
  assert.deepEqual(responses.map(response => response.status).sort(), [200, 409]);
  const rows = (await pool.query("SELECT id,parent_id FROM folders WHERE id=ANY($1::uuid[])", [[a, b]])).rows;
  assert.ok(!(rows.find(row => row.id === a).parent_id === b && rows.find(row => row.id === b).parent_id === a));
});

test("listing an existing folder cycle returns a useful conflict instead of unbounded recursion", async () => {
  const user = await createUser(pool), a = await folder(user, "a"), b = await folder(user, "b");
  await pool.query("UPDATE folders SET parent_id=$1 WHERE id=$2", [b, a]);
  await pool.query("UPDATE folders SET parent_id=$1 WHERE id=$2", [a, b]);
  const response = await route("app/api/folders/route.ts", user.id).GET(new Request(`http://localhost/api/folders?parentId=${a}`));
  assert.equal(response.status, 409);
  assert.match((await response.json()).error, /cycle/i);
});

for (const kind of ["upload", "copy"]) test(`${kind} and concurrent folder trash leave no active child in trash`, async () => {
  const user = await createUser(pool), target = await folder(user, "target");
  let deletion;
  const folders = route("app/api/folders/[id]/route.ts", user.id);
  const store = async () => {
    deletion = folders.DELETE(new Request("http://localhost/folder", { method: "DELETE" }), context(target));
    await new Promise(resolve => setTimeout(resolve, 150));
  };
  storageModule.objectStorage.putObject = store; storageModule.objectStorage.copyObject = store;
  storageModule.objectStorage.removeObject = async () => {};
  let response;
  if (kind === "upload") {
    const form = new FormData(); form.set("folderId", target); form.set("file", new File(["contents"], "new.txt", { type: "text/plain" }));
    response = await route("app/api/upload/route.ts", user.id).POST(new Request("http://localhost/upload", { method: "POST", body: form }));
  } else {
    const source = await file(user, user.root, "source.txt");
    response = await route("app/api/files/[id]/copy/route.ts", user.id).POST(jsonRequest("POST", { name: "new.txt", folderId: target }), context(source.id));
  }
  assert.equal(response.status, 200);
  assert.equal((await deletion).status, 200);
  const children = (await pool.query("SELECT deleted_at FROM files WHERE folder_id=$1", [target])).rows;
  assert.equal(children.length, 1); assert.ok(children[0].deleted_at);
});

test("user deletion queues every object even if external deletion fails", async () => {
  const admin = await createUser(pool, { admin: true }), user = await createUser(pool);
  const a = await file(user, user.root, "a"), b = await file(user, user.root, "b");
  storageModule.objectStorage.removeObject = async () => { throw new Error("Injected S3 outage"); };
  const response = await route("app/api/admin/users/route.ts", admin.id).DELETE(jsonRequest("DELETE", { userIdToDelete: user.id }));
  assert.equal(response.status, 200);
  assert.equal((await pool.query("SELECT * FROM users WHERE id=$1", [user.id])).rowCount, 0);
  assert.deepEqual((await pool.query("SELECT object_key FROM object_deletions ORDER BY object_key")).rows.map(row => row.object_key), [a.key, b.key].sort());
});

test("cleanup respects the owner lock for empty expired folders too", async () => {
  const user = await createUser(pool), parent = await folder(user, "parent");
  const child = await folder(user, "child");
  await pool.query("UPDATE folders SET parent_id=$1 WHERE id=$2", [parent, child]);
  await pool.query("UPDATE folders SET deleted_at=$1 WHERE id=$2", [new Date(0), parent]);
  const blocker = await pool.connect();
  await blocker.query("BEGIN");
  await blocker.query("SELECT user_id FROM quotas WHERE user_id=$1 FOR UPDATE", [user.id]);
  const previous = process.env.MAINTENANCE_TOKEN; process.env.MAINTENANCE_TOKEN = "m".repeat(32);
  const pending = route("app/api/maintenance/cleanup/route.ts", user.id).POST(new Request("http://localhost/cleanup", { method: "POST", headers: { authorization: `Bearer ${"m".repeat(32)}` } }));
  try {
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.equal((await pool.query("SELECT id FROM folders WHERE id=ANY($1::uuid[])", [[parent, child]])).rowCount, 2);
  } finally {
    await blocker.query("ROLLBACK"); blocker.release();
    const response = await pending;
    if (previous === undefined) delete process.env.MAINTENANCE_TOKEN; else process.env.MAINTENANCE_TOKEN = previous;
    assert.equal(response.status, 200);
  }
});

for (const kind of ["upload", "copy"]) test(`failed ${kind} queues unreferenced bytes when compensation cannot reach S3`, async () => {
  const user = await createUser(pool), source = await file(user, user.root, "duplicate.txt");
  const stored = new Set();
  storageModule.objectStorage.putObject = async key => { stored.add(key); };
  storageModule.objectStorage.copyObject = async key => { stored.add(key); };
  storageModule.objectStorage.removeObject = async () => { throw new Error("Injected S3 outage"); };
  let response;
  if (kind === "upload") {
    const form = new FormData(); form.set("folderId", user.root); form.set("file", new File(["contents"], "duplicate.txt"));
    response = await route("app/api/upload/route.ts", user.id).POST(new Request("http://localhost/upload", { method: "POST", body: form }));
  } else response = await route("app/api/files/[id]/copy/route.ts", user.id).POST(jsonRequest("POST", { name: "duplicate.txt", folderId: user.root }), context(source.id));
  assert.equal(response.status, 409); assert.equal(stored.size, 1);
  assert.deepEqual((await pool.query("SELECT object_key FROM object_deletions")).rows.map(row => row.object_key), [...stored]);
  assert.equal((await pool.query("SELECT * FROM files")).rowCount, 1);
});

test("a lost COMMIT response cannot delete bytes belonging to the committed upload", async () => {
  const user = await createUser(pool), stored = new Set();
  storageModule.objectStorage.putObject = async key => { stored.add(key); };
  storageModule.objectStorage.removeObject = async key => { stored.delete(key); };
  const form = new FormData(); form.set("folderId", user.root); form.set("file", new File(["contents"], "new.txt"));
  const response = await route("app/api/upload/route.ts", user.id, false, true).POST(new Request("http://localhost/upload", { method: "POST", body: form }));
  assert.equal(response.status, 500);
  const committed = (await pool.query("SELECT object_key FROM files")).rows;
  assert.equal(committed.length, 1); assert.ok(stored.has(committed[0].object_key));
  assert.equal((await pool.query("SELECT * FROM object_deletions")).rowCount, 0);
});

test("a process exit after storing bytes leaves a durable cleanup intent", async () => {
  const user = await createUser(pool);
  mkdirSync("tmp", { recursive: true });
  const keyFile = path.resolve("tmp", `crash-upload-${randomUUID()}.txt`);
  try {
    const result = spawnSync(process.execPath, ["--import", "tsx", "tests/helpers/crash-upload.mjs"], { encoding: "utf8", env: {
      ...process.env, AUDIT_DB_SCHEMA: database.schema, AUDIT_TEST_USER: user.id, AUDIT_TEST_ROOT: user.root, AUDIT_CRASH_KEY_FILE: keyFile,
    } });
    assert.equal(result.status, 0, result.stderr);
    const key = readFileSync(keyFile, "utf8");
    assert.equal((await pool.query("SELECT * FROM files WHERE object_key=$1", [key])).rowCount, 0);
    assert.equal((await pool.query("SELECT * FROM object_deletions WHERE object_key=$1", [key])).rowCount, 1);
  } finally { try { unlinkSync(keyFile); } catch { /* Child may fail before writing. */ } }
});

test("cleanup cannot remove an in-flight writer's object", async () => {
  const user = await createUser(pool);
  const { drainObjectDeletions } = await import("../app/lib/storage/object-deletions.ts");
  const removed = [];
  storageModule.objectStorage.removeObject = async key => { removed.push(key); };
  storageModule.objectStorage.putObject = async key => {
    assert.equal((await pool.query("SELECT * FROM object_deletions WHERE object_key=$1", [key])).rowCount, 1);
    await drainObjectDeletions();
    assert.equal(removed.length, 0);
  };
  const form = new FormData(); form.set("folderId", user.root); form.set("file", new File(["contents"], "new.txt"));
  assert.equal((await route("app/api/upload/route.ts", user.id).POST(new Request("http://localhost/upload", { method: "POST", body: form }))).status, 200);
  assert.equal((await pool.query("SELECT * FROM object_deletions")).rowCount, 0);
});

test("rejected uploads and copies leave no intent when no bytes were written", async () => {
  const user = await createUser(pool, { allocation: 0 });
  storageModule.objectStorage.putObject = async () => { throw new Error("Rejected upload wrote bytes"); };
  const form = new FormData(); form.set("folderId", user.root); form.set("file", new File(["contents"], "new.txt"));
  assert.equal((await route("app/api/upload/route.ts", user.id).POST(new Request("http://localhost/upload", { method: "POST", body: form }))).status, 413);
  assert.equal((await pool.query("SELECT * FROM object_deletions")).rowCount, 0);
  assert.equal((await route("app/api/files/[id]/copy/route.ts", user.id).POST(jsonRequest("POST", { name: "copy", folderId: user.root }), context(randomUUID()))).status, 404);
  assert.equal((await pool.query("SELECT * FROM object_deletions")).rowCount, 0);
});

test("slow cleanup of another object does not block an active upload committing", async () => {
  const user = await createUser(pool);
  let releasePut, enteredPut, releaseDelete, enteredDelete;
  const putReady = new Promise(resolve => { enteredPut = resolve; });
  const putGate = new Promise(resolve => { releasePut = resolve; });
  const deleteReady = new Promise(resolve => { enteredDelete = resolve; });
  const deleteGate = new Promise(resolve => { releaseDelete = resolve; });
  storageModule.objectStorage.putObject = async (_key, stream) => { stream.destroy(); enteredPut(); await putGate; };
  storageModule.objectStorage.removeObject = async () => { enteredDelete(); await deleteGate; };
  const form = new FormData(); form.set("folderId", user.root); form.set("file", new File(["contents"], "new.txt"));
  const upload = route("app/api/upload/route.ts", user.id).POST(new Request("http://localhost/upload", { method: "POST", body: form }));
  await putReady;
  await pool.query("INSERT INTO object_deletions(object_key) VALUES ('unrelated-stale-object')");
  const { drainObjectDeletions } = await import("../app/lib/storage/object-deletions.ts");
  const cleanup = drainObjectDeletions();
  await deleteReady;
  releasePut();
  try {
    const result = await Promise.race([upload, new Promise(resolve => setTimeout(() => resolve(null), 300))]);
    assert.ok(result, "Upload waited on another object's S3 deletion"); assert.equal(result.status, 200);
  } finally { releaseDelete(); await cleanup; await upload; }
});

test("cleanup reports committed deletions if a later transaction fails", async () => {
  await pool.query("INSERT INTO object_deletions(object_key) VALUES ('stale-object')");
  storageModule.objectStorage.removeObject = async () => {};
  const { drainObjectDeletions } = await import("../app/lib/storage/object-deletions.ts");
  const client = await pool.connect();
  let begins = 0;
  try {
    const removed = await drainObjectDeletions(100, { async query(sql, args) {
      if (sql === "BEGIN" && ++begins === 2) throw new Error("Injected later transaction failure");
      return client.query(sql, args);
    } });
    assert.equal(removed, 1);
    assert.equal((await pool.query("SELECT * FROM object_deletions")).rowCount, 0);
  } finally { client.release(); }
});
