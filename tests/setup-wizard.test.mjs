import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { normalizeStoragePath, renderSetupEnv, validateAdmin } from "../scripts/setup-wizard-core.mjs";

const template = readFileSync("docker/env.example", "utf8");

test("normalizes safe absolute storage paths on Windows and Linux", () => {
  assert.equal(normalizeStoragePath("D:\\Family Files", "windows"), "D:/Family Files");
  assert.equal(normalizeStoragePath("/srv/enderchest/../files", "linux"), "/srv/files");
  assert.throws(() => normalizeStoragePath("C:\\", "windows"));
  assert.throws(() => normalizeStoragePath("/", "linux"));
  assert.throws(() => normalizeStoragePath("relative/path", "linux"));
});

test("Windows storage rejects invalid components while preserving valid Unicode and punctuation", () => {
  for (const component of ['bad?', 'bad|', 'bad<', 'bad>', 'bad*', 'bad"', 'bad:stream', 'bad\u0001', 'trailing.', 'trailing ', 'CON', 'nul.txt', 'COM1', 'LPT9.log']) {
    assert.throws(() => normalizeStoragePath(`D:/family/${component}/files`, "windows"), /valid.*Windows|Windows.*valid/i, component);
  }
  assert.equal(normalizeStoragePath("D:/路,café/$files #1's", "windows"), "D:/路,café/$files #1's");
});

test("guided storage cannot live inside publicly served or application source directories", () => {
  for (const [root, host] of [["D:/EnderChest", "windows"], ["/srv/enderchest", "linux"]]) {
    for (const directory of ["public", "app", "site", "docker", "node_modules"]) {
      assert.throws(() => normalizeStoragePath(`${root}/${directory}/family-files`, host, root), /outside.*application/i);
    }
    assert.equal(normalizeStoragePath(`${root}/enderchest-data`, host, root), `${root}/enderchest-data`);
  }
});

test("validates admin credentials", () => {
  assert.equal(validateAdmin(" Admin@Example.com ", "ValidPass#1234", "ValidPass#1234"), "admin@example.com");
  assert.throws(() => validateAdmin("bad", "ValidPass#1234", "ValidPass#1234"));
  assert.throws(() => validateAdmin("admin@example.com", "short", "short"));
  assert.throws(() => validateAdmin("admin@example.com", "ValidPass#1234", "other"));
});

test("generates independent secrets and literal Compose password", () => {
  const options = { email: "admin@example.com", password: "ValidPass$#1234", storageRoot: "D:/Family Files" };
  const first = renderSetupEnv(template, options);
  const second = renderSetupEnv(template, options);
  assert.match(first, /^BOOTSTRAP_ADMIN_PASSWORD=/m);
  assert.match(first, /^ENDER_STORAGE_ROOT=/m);
  assert.match(first, /^ENDER_SETUP_VERSION=1$/m);
  assert.doesNotMatch(first, /replace_me/);
  assert.notEqual(first.match(/^POSTGRES_PASSWORD=(.*)$/m)?.[1], second.match(/^POSTGRES_PASSWORD=(.*)$/m)?.[1]);
  assert.notEqual(first.match(/^GARAGE_RPC_SECRET=(.*)$/m)?.[1], second.match(/^GARAGE_RPC_SECRET=(.*)$/m)?.[1]);
});

test("accepted password punctuation round-trips through Compose configuration", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "enderchest-env-test-"));
  try {
    const composeFile = path.join(root, "compose.yml");
    await writeFile(composeFile, 'services:\n  probe:\n    image: node:22-bookworm\n    environment:\n      VALUE: ${BOOTSTRAP_ADMIN_PASSWORD}\n');
    for (const password of ["ValidPass1234\\", "ValidPass1234\\'", "ValidPass1234\\\\", "ValidPass'1234", 'ValidPass"1234', "ValidPass$#1234", "ValidPass${VALUE}1234"]) {
      validateAdmin("admin@example.com", password, password);
      const envFile = path.join(root, "setup.env");
      await writeFile(envFile, renderSetupEnv(template, { email: "admin@example.com", password, storageRoot: "/srv/files" }));
      const env = { ...process.env };
      delete env.BOOTSTRAP_ADMIN_PASSWORD;
      const result = spawnSync("docker", ["compose", "--env-file", envFile, "-f", composeFile, "config", "--format", "json"], { encoding: "utf8", env });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(JSON.parse(result.stdout).services.probe.environment.VALUE.replaceAll("$$", "$"), password);
    }
  } finally {
    assert.ok(path.resolve(root).startsWith(path.resolve(tmpdir()) + path.sep));
    await rm(root, { recursive: true, force: true });
  }
});
