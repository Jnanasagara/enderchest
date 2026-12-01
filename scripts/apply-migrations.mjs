import { createHash, randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import pg from "pg";

const migrationRoot = fileURLToPath(new URL("../migrations/", import.meta.url));
const VERSION = /^[0-9]+\.[0-9]+\.[0-9]+$/;
const NAME = /^[0-9]{3,}_[a-z0-9_]+\.sql$/;
const LEGACY = [
  "001_initial_schema.sql", "002_create_sessions_table.sql", "003_create_invites_table.sql",
  "004_fix_users_uuid_default.sql", "005_update_storage_schema.sql",
];

async function loadMigrations(root) {
  const entries = await readdir(root, { withFileTypes: true });
  const migrations = [];
  for (const entry of entries.sort((a, b) => a.name < b.name ? -1 : a.name === b.name ? 0 : 1)) {
    if (!entry.name.endsWith(".sql")) continue;
    if (!entry.isFile() || !NAME.test(entry.name)) throw new Error("Invalid image migration file");
    const raw = await readFile(join(root, entry.name));
    if (raw.length > 4 * 1024 * 1024) throw new Error("Image migration file is too large");
    migrations.push({ name: entry.name, sha256: createHash("sha256").update(raw).digest("hex"),
      sql: new TextDecoder("utf-8", { fatal: true }).decode(raw) });
  }
  return migrations;
}

const describe = migrations => migrations.map(({ name, sha256 }) => ({ name, sha256 }));

export async function migrationInventory(root = migrationRoot) {
  return describe(await loadMigrations(root));
}

const LEGACY_TABLES = ["users", "quotas", "folders", "files", "sessions", "invites"];

async function schemaEffects(client) {
  // Run in the schema being described so deparsed relations and functions
  // are rendered consistently, regardless of differing OIDs or namespaces.
  const { rows } = await client.query(`
    SELECT rel.relname, rel.relkind, rel.relpersistence,
      (SELECT jsonb_agg(jsonb_build_array(a.attname, format_type(a.atttypid, a.atttypmod),
        a.attnotnull, a.attidentity, a.attgenerated, a.attcollation::regcollation::text,
        pg_get_expr(d.adbin, d.adrelid)) ORDER BY a.attnum)
       FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
       WHERE a.attrelid = rel.oid AND a.attnum > 0 AND NOT a.attisdropped) AS columns,
      (SELECT jsonb_agg(jsonb_build_array(c.conname, pg_get_constraintdef(c.oid), c.convalidated) ORDER BY c.conname)
       FROM pg_constraint c WHERE c.conrelid = rel.oid) AS constraints,
      (SELECT jsonb_agg(jsonb_build_array(idx.relname, am.amname, i.indisunique, i.indisprimary,
        i.indisvalid, i.indisready, i.indnullsnotdistinct, pg_get_expr(i.indpred, i.indrelid),
        (SELECT jsonb_agg(pg_get_indexdef(i.indexrelid, n, false) ORDER BY n)
         FROM generate_series(1, i.indnatts) AS n)) ORDER BY idx.relname)
       FROM pg_index i JOIN pg_class idx ON idx.oid = i.indexrelid
       JOIN pg_am am ON am.oid = idx.relam WHERE i.indrelid = rel.oid) AS indexes
    FROM pg_class rel JOIN pg_namespace ns ON ns.oid = rel.relnamespace
    WHERE ns.nspname = current_schema() AND rel.relname = ANY($1)
    ORDER BY rel.relname COLLATE "C"`, [LEGACY_TABLES]);
  return rows;
}

async function verifyLegacySchema(client, migrations) {
  const live = await schemaEffects(client);
  if (live.length === 0) return false;
  if (live.length !== LEGACY_TABLES.length || LEGACY.some((name, index) => migrations[index]?.name !== name)
    || !(await client.query("SELECT 1 FROM pg_extension WHERE extname = 'pgcrypto'")).rowCount) {
    throw new Error("Historical EnderChest schema could not be verified");
  }
  const name = "ender_legacy_" + randomUUID().replaceAll("-", "");
  await client.query("SAVEPOINT legacy_reference");
  let expected;
  try {
    await client.query("CREATE SCHEMA " + name);
    await client.query("SELECT set_config('search_path', $1, true)", [name]);
    for (const { sql } of migrations.slice(0, LEGACY.length)) await runSql(client, sql);
    expected = await schemaEffects(client);
  } finally {
    // Removes all reference DDL and restores search_path to the public schema.
    await client.query("ROLLBACK TO SAVEPOINT legacy_reference");
    await client.query("RELEASE SAVEPOINT legacy_reference");
  }
  if (!isDeepStrictEqual(live, expected)) throw new Error("Legacy EnderChest schema does not match its historical migrations");
  return true;
}

async function verifyRecordedLegacyDefaults(client, rows) {
  if (!rows.some(row => row.filename === LEGACY[3] && row.sha256 === null)) return;
  const { rows: [id] } = await client.query(`
    SELECT pg_get_expr(d.adbin, d.adrelid) AS value
    FROM pg_attribute a JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    WHERE a.attrelid = to_regclass('public.users') AND a.attname = 'id' AND NOT a.attisdropped
  `);
  if (id?.value !== "gen_random_uuid()") throw new Error("Legacy EnderChest schema lacks its recorded users UUID default");
}

async function runSql(client, sql) {
  // SPI executes the whole file, and it rejects transaction-control statements.
  // That keeps a migration's effects inside the same transaction as its ledger row.
  let tag;
  let block;
  do {
    const id = randomUUID().replaceAll("-", "");
    tag = "$ec_sql_" + id + "$";
    block = "$ec_block_" + id + "$";
  } while (sql.includes(tag) || sql.includes(block));
  await client.query(`DO ${block} BEGIN EXECUTE ${tag}${sql}${tag}; END ${block}`);
}

export async function applyMigrations({ inventory, version, env = process.env, root = migrationRoot }) {
  const migrations = await loadMigrations(root);
  if (!isDeepStrictEqual(describe(migrations), inventory)) throw new Error("Image migration inventory does not match signed release");
  const packageVersion = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")).version;
  if (!VERSION.test(version) || version !== packageVersion) throw new Error("Image version does not match signed release");
  const { POSTGRES_HOST, POSTGRES_PORT, POSTGRES_DB, POSTGRES_USER, POSTGRES_PASSWORD } = env;
  if (![POSTGRES_HOST, POSTGRES_DB, POSTGRES_USER, POSTGRES_PASSWORD].every(Boolean)
    || !/^\d{1,5}$/.test(POSTGRES_PORT) || Number(POSTGRES_PORT) < 1 || Number(POSTGRES_PORT) > 65535) {
    throw new Error("Migration database is unavailable");
  }
  const client = new pg.Client({
    host: POSTGRES_HOST, port: Number(POSTGRES_PORT), database: POSTGRES_DB, user: POSTGRES_USER,
    password: POSTGRES_PASSWORD, connectionTimeoutMillis: 10_000, application_name: "enderchest-updater",
  });
  client.on("error", () => { /* The connected query or connection close reports failure. */ });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL lock_timeout = '20s'; SET LOCAL statement_timeout = '15min'; SET LOCAL search_path = public");
    await client.query("SELECT pg_advisory_xact_lock(15873677, 1)");
    await client.query(`
      CREATE TABLE IF NOT EXISTS public.schema_migrations (
        filename TEXT PRIMARY KEY, applied_at TIMESTAMP NOT NULL DEFAULT NOW()
      );
      ALTER TABLE public.schema_migrations ADD COLUMN IF NOT EXISTS sha256 TEXT
    `);
    const { rows } = await client.query("SELECT filename, sha256 FROM public.schema_migrations ORDER BY filename COLLATE \"C\"");
    if (rows.length > migrations.length || rows.some((row, index) =>
      row.filename !== migrations[index].name || (row.sha256 !== null && row.sha256 !== migrations[index].sha256))) {
      throw new Error("Unexpected database migration history");
    }
    let appliedCount = rows.length;
    if (appliedCount === 0 && await verifyLegacySchema(client, migrations)) {
      for (const { name, sha256 } of migrations.slice(0, LEGACY.length)) {
        await client.query("INSERT INTO public.schema_migrations(filename, sha256) VALUES ($1, $2)", [name, sha256]);
      }
      appliedCount = LEGACY.length;
    } else {
      await verifyRecordedLegacyDefaults(client, rows);
      for (const [index, row] of rows.entries()) {
        if (row.sha256 === null) {
          await client.query("UPDATE public.schema_migrations SET sha256 = $2 WHERE filename = $1",
            [row.filename, migrations[index].sha256]);
        }
      }
    }
    const appliedMigrations = [];
    for (const { name, sha256, sql } of migrations.slice(appliedCount)) {
      await runSql(client, sql);
      await client.query("INSERT INTO public.schema_migrations(filename, sha256) VALUES ($1, $2)", [name, sha256]);
      appliedMigrations.push(name);
    }
    await client.query("COMMIT");
    return { version, appliedMigrations };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    await client.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv[2] === "inventory") process.stdout.write(JSON.stringify(await migrationInventory()) + "\n");
    else if (process.argv[2] === "apply") {
      const result = await applyMigrations({
        inventory: JSON.parse(process.env.ENDER_MIGRATION_INVENTORY), version: process.env.ENDER_MIGRATION_VERSION,
      });
      process.stdout.write(JSON.stringify(result) + "\n");
    } else throw new Error("Invalid migration runner command");
  } catch {
    process.stderr.write("EnderChest migration runner failed.\n");
    process.exitCode = 1;
  }
}
