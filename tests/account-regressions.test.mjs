import assert from "node:assert/strict";
import test, { before, beforeEach, after } from "node:test";
import { isolatedDatabase, createUser } from "./helpers/database.mjs";
import { loadRoute } from "./helpers/route.mjs";
import { spawnSync } from "node:child_process";

let database, pool;
before(async () => { database = await isolatedDatabase(); pool = database.pool; global.__pgPool = pool; });
beforeEach(async () => { await pool.query("TRUNCATE users CASCADE"); });
after(async () => { await database?.close(); });

function route(actor, delayCounts = false) {
  return loadRoute("app/api/admin/users/route.ts", {
    "@/app/lib/db": { query: async (sql, args) => (await pool.query(sql, args)).rows },
    "@/app/lib/db/pool": { pool: { async connect() {
      const client = await pool.connect();
      return { release: () => client.release(), async query(sql, args) {
        const result = await client.query(sql, args);
        if (delayCounts && sql.includes("COUNT(*)")) await new Promise(resolve => setTimeout(resolve, 150));
        return result;
      } };
    } } },
    "@/app/lib/auth/session": { getSessionUser: async () => actor, deleteUserSessions: async id => pool.query("DELETE FROM sessions WHERE user_id=$1", [id]) },
    "@/app/lib/auth/csrf": { requireCsrf: () => null },
    "@/app/lib/storage/s3": { objectStorage: { removeObject: async () => {} } },
  });
}
const request = (method, data) => new Request("http://localhost/api/admin/users", {
  method, headers: { "content-type": "application/json" }, body: JSON.stringify(data),
});

test("a disabled administrator cannot replace the last active administrator", async () => {
  const a = await createUser(pool, { admin: true });
  await createUser(pool, { admin: true, status: "disabled" });
  const response = await route(a.id).PATCH(request("PATCH", { userIdToUpdate: a.id, status: "disabled" }));
  assert.equal(response.status, 409);
  assert.equal((await pool.query("SELECT status FROM users WHERE id=$1", [a.id])).rows[0].status, "active");
  assert.equal((await route(a.id).DELETE(request("DELETE", { userIdToDelete: a.id }))).status, 409);
});

test("role changes reject string booleans before changing the sole administrator", async () => {
  const a = await createUser(pool, { admin: true });
  for (const isAdmin of ["false", 0, null, {}, []]) {
    assert.equal((await route(a.id).PATCH(request("PATCH", { userIdToUpdate: a.id, isAdmin }))).status, 400);
    assert.equal((await pool.query("SELECT is_admin FROM users WHERE id=$1", [a.id])).rows[0].is_admin, true);
  }
});

test("concurrent demotions preserve an active administrator", async () => {
  const a = await createUser(pool, { admin: true }), b = await createUser(pool, { admin: true });
  const responses = await Promise.all([a, b].map(user => route(user.id, true).PATCH(request("PATCH", { userIdToUpdate: user.id, isAdmin: false }))));
  assert.deepEqual(responses.map(response => response.status).sort(), [200, 409]);
  assert.equal(Number((await pool.query("SELECT COUNT(*) FROM users WHERE is_admin AND status='active'")).rows[0].count), 1);
});

test("combined activation and role changes can replace a disabled admin without weakening the invariant", async () => {
  const a = await createUser(pool, { admin: true }), b = await createUser(pool, { admin: true, status: "disabled" });
  assert.equal((await route(a.id).PATCH(request("PATCH", { userIdToUpdate: b.id, isAdmin: false }))).status, 200);
  assert.equal((await route(a.id).PATCH(request("PATCH", { userIdToUpdate: b.id, isAdmin: true, status: "active" }))).status, 200);
  assert.equal((await route(a.id).PATCH(request("PATCH", { userIdToUpdate: a.id, isAdmin: false }))).status, 200);
});

test("local bootstrap can recover a legacy instance with only disabled administrators without resetting their password", async () => {
  const user = await createUser(pool, { admin: true, status: "disabled" });
  const { config, schema } = database;
  const result = spawnSync(process.execPath, ["docker/scripts/bootstrap-admin.js"], { encoding: "utf8", env: {
    ...process.env, POSTGRES_HOST: config.host, POSTGRES_PORT: String(config.port), POSTGRES_DB: config.database,
    POSTGRES_USER: config.user, POSTGRES_PASSWORD: config.password, PGOPTIONS: `-c search_path=${schema},public`,
    BOOTSTRAP_ADMIN_EMAIL: `${user.id}@example.invalid`, BOOTSTRAP_ADMIN_PASSWORD: "RecoveryPass#1234",
  } });
  assert.equal(result.status, 0, result.stderr);
  const restored = (await pool.query("SELECT status,is_admin,password_hash FROM users WHERE id=$1", [user.id])).rows[0];
  assert.equal(restored.status, "active"); assert.equal(restored.is_admin, true); assert.equal(restored.password_hash, "test");
});
