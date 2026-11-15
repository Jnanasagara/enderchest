import assert from "node:assert/strict";
import test, { before, beforeEach, after } from "node:test";
import crypto from "node:crypto";
import { isolatedDatabase, createUser } from "./helpers/database.mjs";
import { loadRoute } from "./helpers/route.mjs";
import passwordModule from "../app/lib/auth/password.ts";

const { hashPassword, verifyPassword } = passwordModule;
const currentPassword = "CurrentPass#1234";
const nextPassword = "ChangedPass#5678";
let database, pool, currentHash;
before(async () => {
  database = await isolatedDatabase(); pool = database.pool; global.__pgPool = pool;
  currentHash = await hashPassword(currentPassword);
});
beforeEach(async () => { await pool.query("TRUNCATE users CASCADE"); });
after(async () => { await database?.close(); });

function sessions(cookie, observe = () => {}) {
  return loadRoute("app/lib/auth/session.ts", {
    crypto: { default: crypto },
    "next/headers": { cookies: async () => ({ get: () => cookie === undefined ? undefined : { value: cookie } }) },
    "@/app/lib/db": { query: async (sql, args) => { observe(sql); return (await pool.query(sql, args)).rows; } },
  });
}
function routes(cookie, passwordOverrides = {}) {
  const session = sessions(cookie);
  const dependencies = {
    "@/app/lib/db": { query: async (sql, args) => (await pool.query(sql, args)).rows },
    "@/app/lib/db/pool": { pool },
    "@/app/lib/auth/session": session,
    "@/app/lib/auth/password": { hashPassword, verifyPassword, ...passwordOverrides },
  };
  return {
    login: loadRoute("app/api/auth/login/route.ts", dependencies),
    password: loadRoute("app/api/auth/password/route.ts", dependencies),
  };
}
async function account() {
  const user = await createUser(pool);
  await pool.query("UPDATE users SET password_hash=$1 WHERE id=$2", [currentHash, user.id]);
  const token = crypto.randomUUID();
  await pool.query("INSERT INTO sessions(id,user_id,expires_at) VALUES($1,$2,NOW()+INTERVAL '1 day')", [token, user.id]);
  return { ...user, token, email: `${user.id}@example.invalid` };
}
function request(path, body, token = "") {
  return new Request(`http://localhost${path}`, { method: "POST", headers: {
    "content-type": "application/json", cookie: `session=${token}; csrf=test-csrf`, "x-csrf-token": "test-csrf",
  }, body: JSON.stringify(body) });
}
function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}
function pausedVerification() {
  const ready = deferred(), resume = deferred();
  return { ready: ready.promise, resume: resume.resolve, async verifyPassword(password, hash) {
    const valid = await verifyPassword(password, hash);
    ready.resolve(); await resume.promise; return valid;
  } };
}

test("malformed and noncanonical session cookies are rejected without querying UUID columns", async () => {
  const user = await account();
  for (const cookie of ["not-a-uuid", "a".repeat(36), user.token.replaceAll("-", ""), `{${user.token}}`]) {
    const queries = [];
    assert.equal(await sessions(cookie, sql => queries.push(sql)).getSessionUser(), null);
    assert.equal(queries.length, 0);
  }
  assert.equal(await sessions(user.token).getSessionUser(), user.id);
});

test("a malformed existing session cookie does not prevent a correct sign-in", async () => {
  const user = await account();
  const response = await routes("not-a-uuid").login.POST(request("/api/auth/login", {
    email: user.email, password: currentPassword,
  }, "not-a-uuid"));
  assert.equal(response.status, 200);
  assert.ok(response.cookies.get("session")?.value);
  assert.equal(await sessions(response.cookies.get("session").value).getSessionUser(), user.id);
});

test("password changes roll back the password when session revocation fails", async t => {
  const user = await account();
  await pool.query(`CREATE FUNCTION reject_session_delete() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'injected session revocation failure'; END $$`);
  await pool.query("CREATE TRIGGER reject_session_delete BEFORE DELETE ON sessions FOR EACH ROW EXECUTE FUNCTION reject_session_delete()");
  t.after(async () => {
    await pool.query("DROP TRIGGER reject_session_delete ON sessions");
    await pool.query("DROP FUNCTION reject_session_delete()");
  });
  const response = await routes(user.token).password.POST(request("/api/auth/password", {
    currentPassword, newPassword: nextPassword,
  }, user.token));
  assert.equal(response.status, 500);
  const stored = (await pool.query("SELECT password_hash FROM users WHERE id=$1", [user.id])).rows[0].password_hash;
  assert.equal(await verifyPassword(currentPassword, stored), true);
  assert.equal(await verifyPassword(nextPassword, stored), false);
  assert.equal(await sessions(user.token).getSessionUser(), user.id);
});

test("a login verified before a completed password change cannot issue a surviving old-password session", async () => {
  const user = await account(), pause = pausedVerification();
  const login = routes(undefined, { verifyPassword: pause.verifyPassword }).login.POST(request("/api/auth/login", {
    email: user.email, password: currentPassword,
  }));
  await pause.ready;
  const changed = await routes(user.token).password.POST(request("/api/auth/password", {
    currentPassword, newPassword: nextPassword,
  }, user.token));
  pause.resume();
  const signedIn = await login;
  assert.equal(changed.status, 200);
  assert.equal(signedIn.status, 401);
  assert.equal(Number((await pool.query("SELECT COUNT(*) FROM sessions WHERE user_id=$1", [user.id])).rows[0].count), 0);
});

test("concurrent password changes cannot both reuse the old credential after one revokes it", async () => {
  const user = await account(), ready = deferred();
  let verified = 0;
  const handlers = routes(user.token, { async verifyPassword(password, hash) {
    const valid = await verifyPassword(password, hash);
    if (++verified === 2) ready.resolve();
    await ready.promise; return valid;
  } });
  const responses = await Promise.all([nextPassword, "AnotherPass#9012"].map(newPassword => handlers.password.POST(
    request("/api/auth/password", { currentPassword, newPassword }, user.token))));
  assert.deepEqual(responses.map(response => response.status).sort(), [200, 403]);
  assert.equal(Number((await pool.query("SELECT COUNT(*) FROM sessions WHERE user_id=$1", [user.id])).rows[0].count), 0);
});

test("login rechecks an account suspended while password verification was pending", async () => {
  const user = await account(), pause = pausedVerification();
  const login = routes(undefined, { verifyPassword: pause.verifyPassword }).login.POST(request("/api/auth/login", {
    email: user.email, password: currentPassword,
  }));
  await pause.ready;
  await pool.query("UPDATE users SET status='disabled' WHERE id=$1", [user.id]);
  await pool.query("DELETE FROM sessions WHERE user_id=$1", [user.id]);
  pause.resume();
  const response = await login;
  assert.equal(response.status, 403);
  assert.equal(Number((await pool.query("SELECT COUNT(*) FROM sessions WHERE user_id=$1", [user.id])).rows[0].count), 0);
});
