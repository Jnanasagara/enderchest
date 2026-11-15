import assert from "node:assert/strict";
import test from "node:test";
import { Readable } from "node:stream";
import { loadRoute } from "./helpers/route.mjs";

test("the empty-object path closes its unused input stream", async () => {
  const old = { ...process.env };
  Object.assign(process.env, { S3_BUCKET: "test", S3_ENDPOINT: "http://localhost", S3_REGION: "test", S3_ACCESS_KEY_ID: "test", S3_SECRET_ACCESS_KEY: "test" });
  try {
    const storage = loadRoute("app/lib/storage/s3.ts", { "@aws-sdk/client-s3": { S3Client: class { async send() {} }, PutObjectCommand: class {} } });
    const stream = Readable.from([]);
    await storage.objectStorage.putObject("empty", stream, 0, "text/plain");
    assert.equal(stream.destroyed, true);
  } finally { for (const key of ["S3_BUCKET", "S3_ENDPOINT", "S3_REGION", "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY"]) { if (old[key] === undefined) delete process.env[key]; else process.env[key] = old[key]; } }
});
