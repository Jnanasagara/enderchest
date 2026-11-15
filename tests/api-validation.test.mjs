import assert from "node:assert/strict";
import test from "node:test";
import { loadRoute } from "./helpers/route.mjs";

const id = "00000000-0000-4000-8000-000000000001";
const json = (method, value) => new Request("http://localhost/test", { method, headers: { "content-type": "application/json" }, body: JSON.stringify(value) });
function route(file) {
  return loadRoute(file, {
    "@/app/lib/auth/session": { getSessionUser: async () => id },
    "@/app/lib/auth/csrf": { requireCsrf: () => null },
    "@/app/lib/db": { query: async (sql) => {
      if (/SELECT (id, )?is_admin/.test(sql)) return [{ id, is_admin: true }];
      throw new Error("Malformed input reached SQL");
    } },
  });
}

test("folder listing rejects malformed parent UUIDs before SQL", async () => {
  for (const value of ["bad-id", "-".repeat(36)]) {
    const result = await route("app/api/folders/route.ts").GET(new Request(`http://localhost/api/folders?parentId=${value}`));
    assert.equal(result.status, 400);
  }
});

test("quota changes reject malformed target UUIDs before update SQL", async () => {
  for (const userId of ["bad-id", 123, {}, "-".repeat(36)]) {
    const result = await route("app/api/admin/quotas/route.ts").PATCH(json("PATCH", { userId, allocatedBytes: 10 }));
    assert.equal(result.status, 400);
  }
});

for (const method of ["DELETE", "PATCH"]) test(`invite ${method} rejects malformed UUIDs before mutation SQL`, async () => {
  for (const inviteId of ["bad-id", 123, {}, "-".repeat(36)]) {
    const result = await route("app/api/admin/invite/route.ts")[method](json(method, { inviteId }));
    assert.equal(result.status, 400);
  }
});

for (const [file, method, value] of [
  ["app/api/admin/quotas/route.ts", "PATCH", { userId: id, allocatedBytes: 10 }],
  ["app/api/admin/invite/route.ts", "DELETE", { inviteId: id }],
  ["app/api/admin/invite/route.ts", "PATCH", { inviteId: id }],
]) test(`${file} ${method} handles database failure with a controlled response`, async () => {
  const result = await route(file)[method](json(method, value));
  assert.equal(result.status, 500);
  assert.equal((await result.json()).error, "Request failed");
});

test("protected routes authenticate before reporting malformed target IDs", async () => {
  for (const [file, method, request] of [
    ["app/api/folders/route.ts", "GET", new Request("http://localhost/api/folders?parentId=bad-id")],
    ["app/api/admin/quotas/route.ts", "PATCH", json("PATCH", { userId: "bad-id", allocatedBytes: 1 })],
    ["app/api/admin/invite/route.ts", "DELETE", json("DELETE", { inviteId: "bad-id" })],
  ]) {
    const handler = loadRoute(file, {
      "@/app/lib/auth/session": { getSessionUser: async () => null },
      "@/app/lib/auth/csrf": { requireCsrf: () => null },
      "@/app/lib/db": { query: async () => { throw new Error("Unauthenticated request reached SQL"); } },
    });
    assert.equal((await handler[method](request)).status, 401);
  }
});
