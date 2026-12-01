import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { createVerifiedBackup, ensureBackupSpace, verifyBackup } from "../updater/backup.mjs";

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "ender-verified-backup-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const backup = join(root, "backups");
  await mkdir(backup);
  const source = join(root, "private.env");
  await writeFile(source, "SECRET=fixture\n");
  const id = "8e7ae1bf-0690-4873-acf7-964739ccdb7e";
  const jobId = "93b84af0-d989-4ccb-965a-6c53a47ad47e";
  const options = {
    root: backup, installationId: id, jobId, selection: { version: "0.1.5", image: "fixture" },
    configuration: [{ name: "end.env", path: source }],
    store: {
      bucket: "fixture",
      async *list() { yield { key: "../first.png", size: 5 }; yield { key: "empty", size: 0 }; },
      async get(key) { return { body: Readable.from([key === "empty" ? "" : "photo"]), contentType: "image/png", metadata: {} }; },
    },
    async assertQuiescent() {},
    async dump(destination) { await writeFile(destination, "PGDMP-fixture"); },
  };
  return { backup, options };
}

test("backup publishes only after verifying the database, private settings and every logical object", async t => {
  const { backup, options } = await fixture(t);
  const evidence = await createVerifiedBackup(options);
  assert.equal(evidence.verified, true);
  const path = join(backup, options.jobId);
  assert.equal(await readFile(join(path, "config", "end.env"), "utf8"), "SECRET=fixture\n");
  const manifest = JSON.parse(await readFile(join(path, "storage", "manifest.json"), "utf8"));
  assert.deepEqual(manifest.objects.map(({ key, size }) => ({ key, size })), [
    { key: "../first.png", size: 5 }, { key: "empty", size: 0 },
  ]);
  assert.deepEqual(await verifyBackup(backup, options, evidence), evidence);
  await writeFile(join(path, "storage", manifest.objects[0].filename), "other");
  await assert.rejects(verifyBackup(backup, options, evidence), /hash/i);
});

test("failed or interrupted backup has no final completion and cannot migrate", async t => {
  const { backup, options } = await fixture(t);
  options.store.get = async () => ({ body: Readable.from(["shortened object"]) });
  await assert.rejects(createVerifiedBackup(options), /size/i);
  await assert.rejects(verifyBackup(backup, options));
  assert.ok((await readdir(backup)).every(name => name.startsWith(".partial-")));
});

test("backup checks for continued quiescence before publishing", async t => {
  const { backup, options } = await fixture(t);
  let writesGated = true;
  options.assertQuiescent = async () => { assert.ok(writesGated, "writes resumed"); };
  options.dump = async destination => {
    await writeFile(destination, "PGDMP-fixture");
    writesGated = false;
  };
  await assert.rejects(createVerifiedBackup(options), /writes resumed/);
  await assert.rejects(verifyBackup(backup, options));
});

test("backup capacity includes the logical objects and database estimate", async t => {
  const { backup } = await fixture(t);
  await assert.rejects(ensureBackupSpace(backup, { databaseBytes: 2n ** 62n, objectBytes: 5n, objectCount: 2n }), /space/i);
});
