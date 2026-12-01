import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { S3Client, PutObjectCommand, GetObjectCommand } from "@aws-sdk/client-s3";
import { DockerClient } from "../../updater/docker.mjs";
import { createVerifiedBackup, openGarage, verifyBackup } from "../../updater/backup.mjs";
const label = "io.enderchest.disposable-fixture";
const cli = (...args) => execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

test("real disposable Garage logical backup authenticates downloaded bytes and retains the original object", async t => {
  const name = "ec-task7-garage-" + randomUUID();
  const root = await mkdtemp(join(tmpdir(), "ec-task7-garage-"));
  let client, store;
  t.after(async () => {
    store?.close(); client?.destroy();
    const ids = cli("ps", "-aq", "--no-trunc", "--filter", "label=" + label + "=" + name, "--filter", "name=^/" + name + "$");
    if (/^[a-f0-9]{64}$/.test(ids)) cli("rm", "-f", ids);
    await rm(root, { recursive: true, force: true });
  });
  await copyFile("docker/garage.toml", join(root, "garage.toml"));
  const accessKeyId = "GK" + randomBytes(12).toString("hex");
  const secretAccessKey = randomBytes(32).toString("hex");
  cli("run", "-d", "--pull=never", "--name", name, "--label", label + "=" + name,
    "-p", "127.0.0.1::3900", "--tmpfs", "/var/lib/garage/meta:rw", "--tmpfs", "/var/lib/garage/data:rw",
    "--mount", "type=bind,source=" + join(root, "garage.toml") + ",target=/etc/garage.toml,readonly",
    "-e", "GARAGE_RPC_SECRET=" + randomBytes(32).toString("hex"), "-e", "GARAGE_DEFAULT_ACCESS_KEY=" + accessKeyId,
    "-e", "GARAGE_DEFAULT_SECRET_KEY=" + secretAccessKey, "-e", "GARAGE_DEFAULT_BUCKET=fixture",
    "dxflrs/garage:v2.3.0", "/garage", "server", "--single-node", "--default-bucket");
  const container = await new DockerClient().container(name);
  const endpoint = "http://127.0.0.1:" + container.NetworkSettings.Ports["3900/tcp"][0].HostPort;
  client = new S3Client({ endpoint, region: "garage", forcePathStyle: true, credentials: { accessKeyId, secretAccessKey }, maxAttempts: 1 });
  const contents = Buffer.from("disposable Garage object\0preserved bytes");
  let ready = false;
  for (let i = 0; i < 50; i++) {
    try { await client.send(new PutObjectCommand({ Bucket: "fixture", Key: "files/photo.bin", Body: contents })); ready = true; break; }
    catch { await new Promise(resolve => setTimeout(resolve, 200)); }
  }
  assert.ok(ready, "Disposable Garage did not become ready");
  store = openGarage(new Map(Object.entries({ S3_BUCKET: "fixture", S3_ENDPOINT: endpoint, S3_REGION: "garage", S3_ACCESS_KEY_ID: accessKeyId, S3_SECRET_ACCESS_KEY: secretAccessKey })));
  const backup = join(root, "backups"); await mkdir(backup);
  const configuration = join(root, "fixture.env"); await writeFile(configuration, "fixture-only");
  const options = { root: backup, installationId: randomUUID(), jobId: randomUUID(), selection: { version: "0.2.0", image: "disposable-component" },
    configuration: [{ name: "fixture.env", path: configuration }], store,
    async assertQuiescent() {}, async dump(path) { await writeFile(path, "PGDMP-component-fixture"); } };
  const evidence = await createVerifiedBackup(options);
  await verifyBackup(backup, options, evidence);
  const manifest = JSON.parse(await readFile(join(backup, options.jobId, "storage", "manifest.json")));
  assert.equal(manifest.objects.length, 1);
  assert.deepEqual(await readFile(join(backup, options.jobId, "storage", manifest.objects[0].filename)), contents);
  const original = await client.send(new GetObjectCommand({ Bucket: "fixture", Key: "files/photo.bin" }));
  assert.deepEqual(Buffer.from(await original.Body.transformToByteArray()), contents);
});

test("Docker build context excludes synthetic private PEM and runtime state", async t => {
  const tag = "ec-task7-context:" + randomUUID();
  const root = await mkdtemp(join(tmpdir(), "ec-task7-context-"));
  t.after(async () => {
    const owned = cli("image", "ls", "--quiet", "--no-trunc", "--filter", "label=" + label + "=" + tag);
    if (/^sha256:[a-f0-9]{64}$/.test(owned)) cli("image", "rm", tag);
    await rm(root, { recursive: true, force: true });
  });
  await copyFile(".dockerignore", join(root, ".dockerignore"));
  await mkdir(join(root, "docker", "fixture"), { recursive: true });
  for (const name of ["private.pem", "secret.key", "controller.json", "gateway-secret"]) await writeFile(join(root, "docker", "fixture", name), "synthetic-private");
  await writeFile(join(root, "ordinary.txt"), "included");
  await writeFile(join(root, "Dockerfile"), 'FROM node:22-bookworm-slim\nCOPY . /fixture\nRUN test -f /fixture/ordinary.txt && test -z "$(find /fixture -type f -name private.pem -o -name secret.key -o -name controller.json -o -name gateway-secret)"\n');
  cli("build", "--label", label + "=" + tag, "--tag", tag, root);
});
