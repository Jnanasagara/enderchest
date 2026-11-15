import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { loadRoute } from "./helpers/route.mjs";

test("a multipart file without a filename is rejected without crashing the process", () => {
  const script = `import m from './app/lib/storage/parse-upload.ts';
  const body='--boundary\\r\\nContent-Disposition: form-data; name="file"\\r\\nContent-Type: application/octet-stream\\r\\n\\r\\nhello\\r\\n--boundary--\\r\\n';
  try { await m.parseUpload(new Request('http://localhost/upload',{method:'POST',headers:{'content-type':'multipart/form-data; boundary=boundary'},body}),1024); process.exitCode=2; }
  catch { process.stdout.write('rejected'); }`;
  const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "rejected");
});

test("copy rejects malformed names and UUIDs before accessing storage", async () => {
  const route = loadRoute("app/api/files/[id]/copy/route.ts", {
    "@/app/lib/auth/session": { getSessionUser: async () => "00000000-0000-4000-8000-000000000001" },
    "@/app/lib/auth/csrf": { requireCsrf: () => null },
    "@/app/lib/db/pool": { pool: { connect() { throw new Error("Invalid input reached the database"); } } },
  });
  const valid = "00000000-0000-4000-8000-000000000002";
  for (const data of [{ name: 123, folderId: valid }, { name: {}, folderId: valid }, { name: "copy", folderId: "-".repeat(36) }]) {
    const response = await route.POST(new Request("http://localhost/copy", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data) }), { params: Promise.resolve({ id: valid }) });
    assert.equal(response.status, 400);
  }
});
