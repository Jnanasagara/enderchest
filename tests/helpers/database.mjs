import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import pg from "pg";

export async function isolatedDatabase() {
  if (!process.env.AUDIT_DATABASE_CONFIG) throw new Error("AUDIT_DATABASE_CONFIG must identify a disposable test database");
  const { config } = JSON.parse(readFileSync(process.env.AUDIT_DATABASE_CONFIG, "utf8"));
  if (config.database !== "enderchest_audit" || config.host !== "127.0.0.1") throw new Error("Refusing to use a non-isolated database");
  const schema = `audit_${randomUUID().replaceAll("-", "")}`;
  const admin = new pg.Client(config);
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({ ...config, options: `-c search_path=${schema},public -c statement_timeout=3000`, max: 10 });
  for (const name of readdirSync("migrations").filter(name => name.endsWith(".sql")).sort()) {
    await pool.query(readFileSync(`migrations/${name}`, "utf8"));
  }
  return { pool, schema, config, async close() { await pool.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); } };
}

export async function createUser(pool, { admin = false, status = "active", allocation = 1000 } = {}) {
  const id = randomUUID(), root = randomUUID();
  await pool.query("INSERT INTO users (id,email,password_hash,is_admin,status) VALUES ($1,$2,'test',$3,$4)", [id, `${id}@example.invalid`, admin, status]);
  await pool.query("INSERT INTO quotas(user_id,allocated_bytes) VALUES ($1,$2)", [id, allocation]);
  await pool.query("INSERT INTO folders(id,owner_id,parent_id,name) VALUES ($1,$2,NULL,'root')", [root, id]);
  return { id, root };
}
