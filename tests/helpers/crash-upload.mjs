import { readFileSync, writeFileSync } from "node:fs";
import pg from "pg";
import { loadRoute } from "./route.mjs";

const { config } = JSON.parse(readFileSync(process.env.AUDIT_DATABASE_CONFIG, "utf8"));
if (config.database !== "enderchest_audit" || !/^audit_[a-f0-9]+$/.test(process.env.AUDIT_DB_SCHEMA)) throw new Error("Disposable database required");
const pool = new pg.Pool({ ...config, options: `-c search_path=${process.env.AUDIT_DB_SCHEMA},public` });
global.__pgPool = pool;
const upload = loadRoute("app/api/upload/route.ts", {
  "@/app/lib/db/pool": { pool },
  "@/app/lib/auth/session": { getSessionUser: async () => process.env.AUDIT_TEST_USER },
  "@/app/lib/auth/csrf": { requireCsrf: () => null },
  "@/app/lib/storage/s3": { objectStorage: { async putObject(key) {
    writeFileSync(process.env.AUDIT_CRASH_KEY_FILE, key);
    // Simulate process death after the external store succeeded: no catch or
    // finally handler runs, and PostgreSQL rolls back the open transaction.
    process.exit(0);
  } } },
});
const form = new FormData(); form.set("folderId", process.env.AUDIT_TEST_ROOT); form.set("file", new File(["contents"], "crash.txt"));
await upload.POST(new Request("http://localhost/upload", { method: "POST", body: form }));
throw new Error("Crash injection did not run");
