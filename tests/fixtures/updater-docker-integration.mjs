import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import pg from "pg";
import { DockerClient } from "../../updater/docker.mjs";
import { databaseFreeBytes, dumpDatabase, migrationLedger } from "../../updater/engine-migrations.mjs";
import { containerFingerprint, replacementSpec } from "../../updater/engine-registration.mjs";
import { applyMigrations, migrationInventory } from "../../scripts/apply-migrations.mjs";

const id = "ec-task4-" + randomUUID().slice(0, 12);
const docker = new DockerClient();
const label = "io.enderchest.disposable-fixture";
const cli = (...args) => execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

function removeOwnedContainer(name) {
  const owned = cli("ps", "-aq", "--no-trunc", "--filter", "label=" + label + "=" + id, "--filter", "name=^/" + name + "$");
  if (owned && /^[0-9a-f]{64}$/.test(owned)) cli("rm", "-f", owned);
}

test("real Docker Engine preserves a registered runtime and streams multiplexed exec stdout", async t => {
  const network = id + "-net";
  const original = id + "-node";
  const held = id + "-held";
  const dir = await mkdtemp(join(tmpdir(), id));
  t.after(async () => {
    for (const name of [original, held]) removeOwnedContainer(name);
    try {
      if (cli("network", "inspect", network, "--format", '{{index .Labels "' + label + '"}}') === id) {
        cli("network", "rm", network);
      }
    } catch (error) {
      if (!String(error.stderr).includes("not found")) throw error;
    }
    await rm(dir, { recursive: true, force: true });
  });
  cli("network", "create", "--label", label + "=" + id, network);
  cli("run", "-d", "--pull=never", "--name", original, "--label", label + "=" + id,
    "--network", network, "--network-alias", "app", "--memory", "160m", "--cpus", "0.75",
    "--restart", "unless-stopped", "--env", "KEEP_CONFIG=private-fixture",
    "--mount", "type=bind,source=" + dir + ",target=/fixture,readonly",
    "node:22-bookworm-slim", "node", "-e", "process.on('SIGTERM', () => process.exit(0)); setInterval(() => {}, 10000)");
  const started = await docker.container(original);
  const output = await docker.exec(started.Id, ["node", "-e",
    "process.stderr.write('fixture stderr'); process.stdout.write(process.env.KEEP_CONFIG)"]);
  assert.equal(output.toString(), "private-fixture");
  await docker.stop(started.Id);
  await docker.rename(started.Id, held);
  const retained = await docker.container(held);
  assert.equal(containerFingerprint(retained), containerFingerprint(started), "retained runtime fingerprint changed");
  await docker.create(original, replacementSpec(started, started.Config.Image), "linux/amd64");
  const candidate = await docker.container(original);
  const networkIds = { [network]: started.NetworkSettings.Networks[network].NetworkID };
  assert.equal(containerFingerprint(candidate, { networkIds }), containerFingerprint(started), "created runtime fingerprint changed");
  await docker.start(candidate.Id);
  assert.equal(containerFingerprint(await docker.container(original)), containerFingerprint(started), "started runtime fingerprint changed");
  assert.equal((await docker.exec(candidate.Id, ["node", "-p", "process.env.KEEP_CONFIG"])).toString().trim(), "private-fixture");
});

test("real PostgreSQL migrates the old ledger with verified checksums and rolls back a failing file", async t => {
  const name = id + "-db";
  const sql = await mkdtemp(join(tmpdir(), id));
  let client;
  t.after(async () => {
    await client?.end();
    removeOwnedContainer(name);
    await rm(sql, { recursive: true, force: true });
  });
  cli("run", "-d", "--pull=never", "--name", name, "--label", label + "=" + id,
    "-p", "127.0.0.1::5432", "--tmpfs", "/var/lib/postgresql/data:rw",
    "-e", "POSTGRES_DB=fixture", "-e", "POSTGRES_USER=fixture", "-e", "POSTGRES_PASSWORD=disposable-fixture",
    "postgres:16-bookworm");
  const inspect = await docker.container(name);
  const port = inspect.NetworkSettings.Ports["5432/tcp"][0].HostPort;
  const env = { POSTGRES_HOST: "127.0.0.1", POSTGRES_PORT: port, POSTGRES_DB: "fixture",
    POSTGRES_USER: "fixture", POSTGRES_PASSWORD: "disposable-fixture" };
  for (let tries = 0; tries < 40; tries++) {
    client = new pg.Client({ host: env.POSTGRES_HOST, port: Number(port), database: env.POSTGRES_DB,
      password: env.POSTGRES_PASSWORD, user: env.POSTGRES_USER, connectionTimeoutMillis: 2000 });
    client.on("error", () => {});
    try { await client.connect(); await client.query("SELECT 1"); break; }
    catch { await client.end(); client = null; await new Promise(resolve => setTimeout(resolve, 500)); }
  }
  assert.ok(client, "disposable PostgreSQL did not become ready");
  const root = new URL("../../migrations/", import.meta.url);
  const files = (await readdir(root)).sort();
  const version = JSON.parse(await readFile(new URL("../../package.json", import.meta.url))).version;
  const inventory = await migrationInventory();
  for (const file of files.slice(0, 5)) {
    await client.query(await readFile(new URL(file, root), "utf8"));
  }
  await client.query("CREATE TABLE schema_migrations(filename text primary key, applied_at timestamp not null default now())");
  for (const file of files.slice(0, 5)) await client.query("INSERT INTO schema_migrations(filename) VALUES ($1)", [file]);
  assert.deepEqual(await applyMigrations({ inventory, version, env }), { version, appliedMigrations: files.slice(5) });
  assert.deepEqual((await client.query("SELECT filename AS name, sha256 FROM schema_migrations ORDER BY filename")).rows, inventory);
  assert.deepEqual(await applyMigrations({ inventory, version, env }), { version, appliedMigrations: [] });
  assert.ok(await databaseFreeBytes(docker, inspect) > 0n);
  assert.deepEqual(await migrationLedger(docker, inspect, env), { exists: true, rows: inventory });
  const dump = join(sql, "verified.dump");
  await dumpDatabase(docker, inspect, env, dump, 16n * 1024n * 1024n);
  assert.equal((await readFile(dump)).subarray(0, 5).toString("ascii"), "PGDMP");


  for (const file of files) await writeFile(join(sql, file), await readFile(new URL(file, root)));
  await writeFile(join(sql, "010_valid_fixture.sql"), "CREATE TABLE fixture_must_not_commit (id integer);");
  await writeFile(join(sql, "011_failing_fixture.sql"), "CREATE TABLE fixture_invalid (id nonexistent_type);");
  await assert.rejects(applyMigrations({ inventory: await migrationInventory(sql), version, env, root: sql }),
    /nonexistent_type/);
  assert.equal((await client.query("SELECT to_regclass('public.fixture_must_not_commit')")).rows[0].to_regclass, null);
  assert.deepEqual((await client.query("SELECT filename AS name, sha256 FROM schema_migrations ORDER BY filename")).rows, inventory);
  const commitRoot = join(sql, "commit");
  await mkdir(commitRoot);
  for (const file of files) await writeFile(join(commitRoot, file), await readFile(new URL(file, root)));
  await writeFile(join(commitRoot, "010_transaction_fixture.sql"), "CREATE TABLE fixture_invalid_commit (id integer); COMMIT;");
  await assert.rejects(applyMigrations({ inventory: await migrationInventory(commitRoot), version, env, root: commitRoot }),
    /transaction|commit/i);
  assert.equal((await client.query("SELECT to_regclass('public.fixture_invalid_commit')")).rows[0].to_regclass, null);

  // A second database in the same disposable cluster reproduces the old
  // shape with no ledger and with all but the users UUID default installed.
  await client.query("CREATE DATABASE legacy_shape");
  const legacyEnv = { ...env, POSTGRES_DB: "legacy_shape" };
  const legacyClient = new pg.Client({
    host: env.POSTGRES_HOST, port: Number(port), database: legacyEnv.POSTGRES_DB,
    password: env.POSTGRES_PASSWORD, user: env.POSTGRES_USER, connectionTimeoutMillis: 2000,
  });
  legacyClient.on("error", () => {});
  await legacyClient.connect();
  try {
    for (const index of [0, 1, 2, 4]) await legacyClient.query(await readFile(new URL(files[index], root), "utf8"));
    await assert.rejects(applyMigrations({ inventory, version, env: legacyEnv }), /legacy.*schema/i);
    assert.equal((await legacyClient.query("SELECT to_regclass('public.schema_migrations')")).rows[0].to_regclass, null);
    assert.equal((await legacyClient.query("SELECT count(*)::int AS count FROM pg_namespace WHERE nspname LIKE 'ender_legacy_%'")).rows[0].count, 0);
    await legacyClient.query(await readFile(new URL(files[3], root), "utf8"));
    assert.deepEqual(await applyMigrations({ inventory, version, env: legacyEnv }), { version, appliedMigrations: files.slice(5) });
    assert.deepEqual((await legacyClient.query("SELECT filename AS name, sha256 FROM schema_migrations ORDER BY filename")).rows, inventory);
    assert.equal((await legacyClient.query("SELECT count(*)::int AS count FROM pg_namespace WHERE nspname LIKE 'ender_legacy_%'")).rows[0].count, 0);
  } finally {
    await legacyClient.end();
  }

});
