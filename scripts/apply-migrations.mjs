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

async function existingLegacySchema(client) {
  const { rows: [legacy] } = await client.query(`
    SELECT to_regclass('public.users') IS NOT NULL AS present,
      to_regclass('public.quotas') IS NOT NULL
      AND to_regclass('public.folders') IS NOT NULL
      AND to_regclass('public.files') IS NOT NULL
      AND to_regclass('public.sessions') IS NOT NULL
      AND to_regclass('public.invites') IS NOT NULL
      AND (SELECT count(*) FROM information_schema.columns WHERE table_schema = 'public'
        AND ((table_name = 'folders' AND column_name = 'updated_at')
          OR (table_name = 'files' AND column_name IN ('name', 'updated_at')))) = 3
      AND (SELECT count(*) FROM pg_constraint
        WHERE (conname = 'unique_folder_name_per_parent' AND conrelid = to_regclass('public.folders'))
           OR (conname = 'unique_file_name_per_folder' AND conrelid = to_regclass('public.files'))) = 2
      AS complete
  `);
  if (legacy.present && !legacy.complete) throw new Error("Legacy EnderChest schema is incomplete");
  return legacy.present;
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
    if (appliedCount === 0 && await existingLegacySchema(client)) {
      if (LEGACY.some((name, index) => migrations[index]?.name !== name)) throw new Error("Unknown historical baseline");
      for (const { name, sha256 } of migrations.slice(0, LEGACY.length)) {
        await client.query("INSERT INTO public.schema_migrations(filename, sha256) VALUES ($1, $2)", [name, sha256]);
      }
      appliedCount = LEGACY.length;
    } else {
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
