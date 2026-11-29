import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { access, lstat, mkdir, open, readdir, realpath, rename, statfs } from "node:fs/promises";
import { join } from "node:path";
import { GetObjectCommand, ListObjectsV2Command, S3Client } from "@aws-sdk/client-s3";
import { CONFIG_NAME } from "./engine-registration.mjs";
import { atomicWriteJson, isUuid, readJson, syncDirectory } from "./state.mjs";

const MiB = 1024 * 1024;
const MANIFEST_LIMIT = 128 * MiB;
const CONFIG_LIMIT = 8 * MiB;
const MAX_OBJECTS = 250_000n;
const HASH = /^[a-f0-9]{64}$/;
const hex = value => createHash("sha256").update(value).digest("hex");

async function checkedDirectory(path) {
  const stats = await lstat(path);
  if (!stats.isDirectory() || await realpath(path) !== path) throw new Error("Invalid backup directory");
}

export async function freeBytes(path) {
  const stat = await statfs(path, { bigint: true });
  return stat.bavail * stat.bsize;
}

export async function ensureBackupSpace(root, { databaseBytes, objectBytes, objectCount }) {
  await checkedDirectory(root);
  await access(root, constants.W_OK);
  if (objectCount > MAX_OBJECTS) throw new Error("Backup has too many objects");
  const databaseBudget = 2n * databaseBytes + BigInt(32 * MiB);
  const required = databaseBudget + objectBytes + objectCount * 8192n + BigInt(256 * MiB);
  if (await freeBytes(root) < required) throw new Error("Insufficient backup space");
  return databaseBudget;
}

export async function summarizeObjects(store) {
  let objectBytes = 0n;
  let objectCount = 0n;
  for await (const { size } of store.list()) {
    if (!Number.isSafeInteger(size) || size < 0) throw new Error("Invalid object size");
    objectCount++;
    if (objectCount > MAX_OBJECTS) throw new Error("Backup has too many objects");
    objectBytes += BigInt(size);
  }
  return { objectBytes, objectCount };
}

export function openGarage(env, signal) {
  const bucket = env.get("S3_BUCKET");
  const commandSignal = () => {
    const timeout = AbortSignal.timeout(120_000);
    return signal ? AbortSignal.any([timeout, signal]) : timeout;
  };
  const client = new S3Client({
    endpoint: env.get("S3_ENDPOINT"), region: env.get("S3_REGION"),
    forcePathStyle: true, credentials: { accessKeyId: env.get("S3_ACCESS_KEY_ID"),
      secretAccessKey: env.get("S3_SECRET_ACCESS_KEY") },
    maxAttempts: 2,
  });
  return {
    bucket,
    async *list() {
      let token;
      const tokens = new Set();
      do {
        const response = await client.send(new ListObjectsV2Command({
          Bucket: bucket, ContinuationToken: token,
        }), { abortSignal: commandSignal() });
        for (const record of response.Contents ?? []) yield {
          key: record.Key, size: record.Size, etag: record.ETag,
        };
        token = response.NextContinuationToken;
        if (response.IsTruncated && !token || token && (tokens.has(token) || tokens.size >= 250_000)) {
          throw new Error("Invalid Garage object listing");
        }
        if (token) tokens.add(token);
      } while (token);
    },
    async get(key, etag) {
      const response = await client.send(new GetObjectCommand({
        Bucket: bucket, Key: key, IfMatch: etag,
      }), { abortSignal: commandSignal() });
      if (!response.Body) throw new Error("Garage backup object body unavailable");
      return { body: response.Body, contentType: response.ContentType, metadata: response.Metadata ?? {} };
    },
    close() { client.destroy(); },
  };
}

async function fileEvidence(path, header = null) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1) throw new Error("Invalid backup file");
    if (header) {
      const bytes = Buffer.alloc(header.length);
      await handle.read(bytes, 0, bytes.length, 0);
      if (bytes.toString() !== header) throw new Error("Invalid database backup format");
    }
    const hash = createHash("sha256");
    let size = 0;
    for await (const chunk of handle.createReadStream({ start: 0, autoClose: false })) {
      size += chunk.length;
      hash.update(chunk);
    }
    if (size !== stat.size) throw new Error("Changed backup file");
    return { sha256: hash.digest("hex"), size };
  } finally {
    await handle.close();
  }
}

async function writeChunks(path, contents, limit) {
  const handle = await open(path, "wx", 0o600);
  try {
    const hash = createHash("sha256");
    let size = 0;
    for await (const value of contents) {
      const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
      size += chunk.length;
      if (size > limit) throw new Error("Backup object size changed or exceeded its limit");
      hash.update(chunk);
      await handle.writeFile(chunk);
    }
    await handle.sync();
    return { sha256: hash.digest("hex"), size };
  } finally {
    await handle.close();
  }
}

async function assertFiles(directory, names) {
  const entries = await readdir(directory);
  if (entries.length !== names.size || entries.some(name => !names.has(name))) {
    throw new Error("Incomplete or unexpected backup files");
  }
}

async function verifyFile(path, expected, header) {
  if (!expected || !HASH.test(expected.sha256) || !Number.isSafeInteger(expected.size)
    || expected.size < 0) throw new Error("Invalid backup file manifest");
  const actual = await fileEvidence(path, header);
  if (actual.sha256 !== expected.sha256 || actual.size !== expected.size) throw new Error("Backup file hash or size mismatch");
}

async function verifyBackupDirectory(directory, { installationId, jobId, selection }, expected) {
  await checkedDirectory(directory);
  await assertFiles(directory, new Set(["database.dump", "config", "storage", "completion.json"]));
  const completionPath = join(directory, "completion.json");
  const completion = await readJson(completionPath, MiB);
  const record = { verified: true, id: jobId, sha256: (await fileEvidence(completionPath)).sha256 };
  if (completion?.format !== 1 || completion.installationId !== installationId || completion.jobId !== jobId
    || completion.selection?.image !== selection.image || completion.selection?.version !== selection.version
    || (expected && (expected.verified !== true || expected.id !== jobId || expected.sha256 !== record.sha256))
    || !Array.isArray(completion.configuration) || completion.configuration.length < 1
    || completion.configuration.length > 64) throw new Error("Backup completion identity or hash mismatch");
  await verifyFile(join(directory, "database.dump"), completion.database, "PGDMP");

  const config = join(directory, "config");
  await checkedDirectory(config);
  const configNames = new Set();
  for (const entry of completion.configuration) {
    if (!CONFIG_NAME.test(entry?.name) || configNames.has(entry.name)) throw new Error("Invalid backup configuration manifest");
    configNames.add(entry.name);
    await verifyFile(join(config, entry.name), entry);
  }
  await assertFiles(config, configNames);

  const storage = join(directory, "storage");
  await checkedDirectory(storage);
  const storageManifest = join(storage, "manifest.json");
  await verifyFile(storageManifest, completion.storage);
  const objects = await readJson(storageManifest, MANIFEST_LIMIT);
  if (objects?.version !== 1 || typeof objects.bucket !== "string" || objects.bucket !== completion.bucket
    || !Array.isArray(objects.objects) || objects.objects.length > MAX_OBJECTS) {
    throw new Error("Invalid backup storage manifest");
  }
  const objectNames = new Set(["manifest.json"]);
  for (const object of objects.objects) {
    if (typeof object?.key !== "string" || object.filename !== hex(object.key) + ".bin"
      || objectNames.has(object.filename)) throw new Error("Invalid backup object manifest");
    objectNames.add(object.filename);
    await verifyFile(join(storage, object.filename), object);
  }
  await assertFiles(storage, objectNames);
  return record;
}

export async function verifyBackup(root, options, expected) {
  if (!isUuid(options.jobId) || !isUuid(options.installationId)) throw new Error("Invalid backup identity");
  return verifyBackupDirectory(join(root, options.jobId), options, expected);
}

export async function createVerifiedBackup(options) {
  const { root, installationId, jobId, selection, configuration, store, dump, assertQuiescent } = options;
  if (!isUuid(installationId) || !isUuid(jobId)) throw new Error("Invalid backup identity");
  await assertQuiescent();
  await checkedDirectory(root);
  const partial = join(root, ".partial-" + jobId + "-" + randomUUID());
  const final = join(root, jobId);
  const config = join(partial, "config");
  const storage = join(partial, "storage");
  await mkdir(partial, { mode: 0o700 });
  await mkdir(config, { mode: 0o700 });
  await mkdir(storage, { mode: 0o700 });

  const db = join(partial, "database.dump");
  await dump(db);
  const database = await fileEvidence(db, "PGDMP");
  await assertQuiescent();
  const settings = [];
  for (const { name, path } of configuration) {
    if (!CONFIG_NAME.test(name) || await realpath(path) !== path) throw new Error("Invalid private configuration path");
    const local = await lstat(path);
    if (!local.isFile() || local.nlink !== 1 || local.size > CONFIG_LIMIT) throw new Error("Invalid private configuration file");
    const result = await writeChunks(join(config, name), createReadStream(path, { flags: constants.O_RDONLY | constants.O_NOFOLLOW }), CONFIG_LIMIT);
    settings.push({ name, ...result });
  }
  await syncDirectory(config);

  const manifest = { version: 1, bucket: store.bucket, objects: [] };
  let manifestBytes = 0;
  for await (const { key, size, etag } of store.list()) {
    if (typeof key !== "string" || !key || Buffer.byteLength(key) > 1024
      || !Number.isSafeInteger(size) || size < 0 || manifest.objects.length >= MAX_OBJECTS) {
      throw new Error("Invalid Garage backup object listing");
    }
    const filename = hex(key) + ".bin";
    const { body, contentType, metadata } = await store.get(key, etag);
    const result = await writeChunks(join(storage, filename), body, size);
    if (result.size !== size) throw new Error("Garage object size changed during backup");
    const object = { key, filename, ...result, contentType, metadata: metadata ?? {} };
    manifestBytes += Buffer.byteLength(JSON.stringify(object)) + 1;
    if (manifestBytes >= MANIFEST_LIMIT - 4096) throw new Error("Backup storage manifest is too large");
    manifest.objects.push(object);
  }

  const storageManifest = join(storage, "manifest.json");
  await atomicWriteJson(storageManifest, manifest);
  await atomicWriteJson(join(partial, "completion.json"), {
    format: 1, installationId, jobId, selection, bucket: store.bucket, database,
    configuration: settings, storage: await fileEvidence(storageManifest),
  });
  const verified = await verifyBackupDirectory(partial, options);
  await assertQuiescent();
  // A final backup directory is nonempty. rename cannot replace a previously completed backup.
  await rename(partial, final);
  await syncDirectory(root);
  return verified;
}

export async function probeGarage(store) {
  for await (const { key, size, etag } of store.list()) {
    const { body } = await store.get(key, etag);
    try {
      if (size > 0) {
        for await (const chunk of body) {
          if (chunk.length > 0) return;
        }
        throw new Error("Garage object content unavailable");
      }
      for await (const chunk of body) {
        if (chunk.length > 0) throw new Error("Garage object size changed");
      }
    } finally {
      body.destroy();
    }
    return;
  }
}
