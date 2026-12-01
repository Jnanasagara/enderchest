import { open } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { INSTALLATION_LABEL, JOB_LABEL, containerEnv } from "./engine-registration.mjs";

const DB_KEYS = ["POSTGRES_HOST", "POSTGRES_PORT", "POSTGRES_DB", "POSTGRES_USER", "POSTGRES_PASSWORD"];
const MIGRATION_PATH = "/app/scripts/apply-migrations.mjs";
const SQL_LEDGER = `SELECT COALESCE(json_agg(json_build_object('name', filename, 'sha256', to_jsonb(sm)->>'sha256')
  ORDER BY filename COLLATE "C"), '[]'::json) FROM public.schema_migrations sm`;
const SQL_TABLE = "SELECT to_regclass('public.schema_migrations') IS NOT NULL";
const SQL_SIZE = "SELECT pg_database_size(current_database())";
const MIGRATION_TIMEOUT = 30 * 60 * 1000;
const LEGACY_APPLIED = 5;

export function databaseSettings(appEnv, postgres) {
  const server = containerEnv(postgres);
  if (appEnv.get("POSTGRES_HOST") !== "postgres" || appEnv.get("POSTGRES_PORT") !== "5432"
    || DB_KEYS.slice(2).some(key => !appEnv.get(key) || appEnv.get(key) !== server.get(key))) {
    throw new Error("App database settings differ from the registered database");
  }
  return Object.fromEntries(DB_KEYS.map(key => [key, appEnv.get(key)]));
}

function dbOptions(settings) {
  return ["--host=127.0.0.1", "--port=5432", "--no-password", "--username=" + settings.POSTGRES_USER,
    "--dbname=" + settings.POSTGRES_DB];
}

function pgEnv(settings) {
  return ["PGPASSWORD=" + settings.POSTGRES_PASSWORD, "PGCONNECT_TIMEOUT=10", "PGOPTIONS=-c statement_timeout=30000"];
}

async function query(docker, postgres, settings, statement) {
  const bytes = await docker.exec(postgres.Id, ["psql", "-XAt", "--set=ON_ERROR_STOP=1",
    ...dbOptions(settings), "--command", statement], { env: pgEnv(settings), maxBytes: 256 * 1024 });
  return bytes.toString("utf8").trim();
}

export async function databaseSize(docker, postgres, settings) {
  const size = await query(docker, postgres, settings, SQL_SIZE);
  if (!/^\d{1,18}$/.test(size)) throw new Error("Invalid database size");
  return BigInt(size);
}

export async function databaseFreeBytes(docker, postgres) {
  const output = (await docker.exec(postgres.Id, ["df", "-Pk", "/var/lib/postgresql/data"],
    { maxBytes: 4096 })).toString("utf8").trim().split("\n");
  const row = output.at(-1)?.match(/^(.*?)\s+(\d+)\s+(\d+)\s+(\d+)\s+\d+%\s+(\S+)$/);
  if (output.length !== 2 || !row) throw new Error("Database filesystem space could not be verified");
  return BigInt(row[4]) * 1024n;
}

export async function migrationLedger(docker, postgres, settings) {
  const exists = await query(docker, postgres, settings, SQL_TABLE);
  if (exists === "f") return { exists: false, rows: [] };
  if (exists !== "t") throw new Error("Invalid migration history");
  const rows = JSON.parse(await query(docker, postgres, settings, SQL_LEDGER));
  if (!Array.isArray(rows) || rows.length > 1000 || rows.some(item => !/^[0-9]{3,}_[a-z0-9_]+\.sql$/.test(item?.name)
    || (item.sha256 !== null && !/^[0-9a-f]{64}$/.test(item.sha256)))) throw new Error("Invalid migration history");
  return { exists: true, rows };
}

export async function verifyUpgradePath(docker, app, ledger, migrations) {
  const current = JSON.parse((await docker.exec(app.Id, ["node", MIGRATION_PATH, "inventory"],
    { maxBytes: 256 * 1024 })).toString("utf8"));
  const stack = new Map(current.map(({ name, sha256 }) => [name, sha256]));
  const pathMatches = ledger.rows.every(({ name, sha256 }, index) => name === migrations[index]?.name
      && migrations[index].sha256 === (sha256 ?? stack.get(name)));
  const baselineMatches = ledger.rows.length || (migrations.length >= LEGACY_APPLIED
    && migrations.slice(0, LEGACY_APPLIED).every(({ name, sha256 }) => stack.get(name) === sha256));
  if (!pathMatches || !baselineMatches) throw new Error("Target migration history does not match the installed database");
}

export async function dumpDatabase(docker, postgres, settings, path, budget) {
  const maxBytes = Number(budget);
  if (!Number.isSafeInteger(maxBytes)) throw new Error("Unsupported database backup size");
  const handle = await open(path, "wx", 0o600);
  try {
    await docker.exec(postgres.Id, ["pg_dump", "--format=custom", "--lock-wait-timeout=20s", ...dbOptions(settings)], {
      env: pgEnv(settings).filter(value => !value.startsWith("PGOPTIONS=")),
      output: chunk => handle.writeFile(chunk), maxBytes, timeout: 6 * 60 * 60 * 1000,
    });
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export function migrationSpec(engine, installationId, evidence, settings) {
  const inventory = JSON.stringify(evidence.migrations);
  if (Buffer.byteLength(inventory) > 96 * 1024) throw new Error("Migration inventory exceeds the runner limit");
  return {
    Image: evidence.target.image,
    Entrypoint: ["node", MIGRATION_PATH],
    Cmd: ["apply"],
    Env: [
      ...Object.entries(settings).map(([name, value]) => name + "=" + value),
      "ENDER_MIGRATION_INVENTORY=" + inventory,
      "ENDER_MIGRATION_VERSION=" + evidence.target.version,
    ],
    Labels: { [INSTALLATION_LABEL]: installationId, [JOB_LABEL]: evidence.jobId },
    HostConfig: {
      NetworkMode: engine.network.name, RestartPolicy: { Name: "no" },
      ReadonlyRootfs: true, CapDrop: ["ALL"], SecurityOpt: ["no-new-privileges"],
      LogConfig: { Type: "json-file", Config: { "max-size": "128k", "max-file": "1" } },
    },
    NetworkingConfig: { EndpointsConfig: { [engine.network.name]: {} } },
  };
}

export function assertMigration(container, name, id, spec, imageId) {
  const { Config, HostConfig } = container ?? {};
  const env = Config?.Env ?? [];
  if (!container || container.Id !== id || container.Name !== "/" + name || container.Image !== imageId
    || Config.Image !== spec.Image || !isDeepStrictEqual(Config.Entrypoint, spec.Entrypoint)
    || !isDeepStrictEqual(Config.Cmd, spec.Cmd) || container.Mounts.length || HostConfig.Privileged
    || HostConfig.NetworkMode !== spec.HostConfig.NetworkMode || HostConfig.AutoRemove
    || !HostConfig.ReadonlyRootfs || HostConfig.RestartPolicy?.Name !== "no"
    || Object.entries(spec.Labels).some(([key, value]) => Config.Labels?.[key] !== value)
    || spec.Env.some(entry => !env.includes(entry))
    || env.some(entry => /^(?:POSTGRES_|S3_|AWS_|DOCKER_|MAINTENANCE_TOKEN=)/.test(entry) && !spec.Env.includes(entry))) {
    throw new Error("Registered migration runner does not match");
  }
  return container;
}

export async function waitForMigration(docker, id) {
  const response = await docker.json("POST", "/containers/" + id + "/wait?condition=not-running", undefined,
    { timeout: MIGRATION_TIMEOUT });
  if (response?.StatusCode !== 0 || response.Error?.Message) throw new Error("Target image migration did not complete");
}

export async function migrationResult(docker, runner, evidence, postgres, settings) {
  if (runner.State.Status !== "exited" || runner.State.ExitCode !== 0) throw new Error("Target migration outcome is uncertain");
  const result = JSON.parse((await docker.logs(runner.Id)).toString("utf8"));
  const baseline = evidence.ledger.rows.length;
  const same = isDeepStrictEqual(result.appliedMigrations, evidence.migrations.slice(baseline).map(item => item.name));
  const adoptedLegacy = baseline === 0
    && isDeepStrictEqual(result.appliedMigrations, evidence.migrations.slice(LEGACY_APPLIED).map(item => item.name));
  if (result.version !== evidence.target.version || (!same && !adoptedLegacy)
    || !isDeepStrictEqual(await migrationLedger(docker, postgres, settings), { exists: true, rows: evidence.migrations })) {
    throw new Error("Target migration result disagrees with the database");
  }
  return { appliedMigrations: result.appliedMigrations };
}
