// Creates only an explicitly named disposable project. Existing installations
// are never started, stopped, migrated, or used by this runner.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { renderSetupEnv } from "../scripts/setup-wizard-core.mjs";

const statePath = path.resolve("tmp/isolated-install.json");
const mode = process.argv[2];
const base = "http://localhost:3004";
function run(command, args, env = process.env) {
  const result = spawnSync(command, args, { stdio: "inherit", env });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} failed (exit ${result.status})`);
}

if (mode === "up") {
  const suffix = randomUUID().slice(0, 8);
  const project = `enderchest-audit-${suffix}`;
  const root = path.resolve("backups", `audit-install-${suffix}`);
  await mkdir(path.join(root, "objects"), { recursive: true });
  await writeFile(path.join(root, "objects", ".enderchest-storage-id"), randomBytes(16).toString("hex"));
  await mkdir(path.join(root, "backups"));
  const email = "audit-install@example.invalid";
  const password = `${"Aa1!".repeat(18)}FullPassword$#\\`;
  const template = await readFile("docker/env.example", "utf8");
  let config = renderSetupEnv(template, { email, password, storageRoot: root.replaceAll("\\", "/") });
  config = config.replace(/^LOGIN_RATE_LIMIT_MAX=.*$/m, "LOGIN_RATE_LIMIT_MAX=50")
    .replace(/^INVITE_RATE_LIMIT_MAX=.*$/m, "INVITE_RATE_LIMIT_MAX=50")
    .replace(/^S3_PUBLIC_ENDPOINT=.*$/m, "S3_PUBLIC_ENDPOINT=http://localhost:3904");
  config += `ENDER_BACKUP_ROOT="${path.join(root, "backups").replaceAll("\\", "/")}"\n`;
  const envFile = path.join(root, "setup.env");
  await writeFile(envFile, config, { mode: 0o600, flag: "wx" });
  const overlay = path.join(root, "override.yml");
  const image = `enderchest-audit-app:${suffix}`;
  await writeFile(overlay, `services:
  postgres:
    container_name: !reset null
  migrate:
    container_name: !reset null
  garage:
    container_name: !reset null
    ports: !override ["127.0.0.1:3904:3900"]
  s3-init:
    image: ${image}
    environment:
      S3_CORS_ORIGINS: ${base}
  bootstrap-admin:
    image: ${image}
    container_name: !reset null
  app:
    image: ${image}
    container_name: !reset null
    ports: !override ["127.0.0.1:3004:3000"]
  cleanup:
    image: ${image}
`, { flag: "wx" });
  const compose = ["compose", "-p", project, "--env-file", envFile, "-f", path.resolve("docker/docker-compose.yml"), "-f", path.resolve("docker/compose.install.yml"), "-f", overlay];
  await mkdir("tmp", { recursive: true });
  await writeFile(statePath, JSON.stringify({ project, root, compose, email, password, image, maintenanceToken: config.match(/^MAINTENANCE_TOKEN=(.*)$/m)[1] }), { mode: 0o600 });
  run("docker", [...compose, "config", "--quiet"]);
  run("docker", [...compose, "up", "-d", "--build", "--wait"]);
  const response = await fetch(`${base}/api/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password }) });
  assert.equal(response.status, 200, "Fresh administrator must sign in using the complete punctuation/long password");
  const wrongSuffix = await fetch(`${base}/api/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password: `${"Aa1!".repeat(18)}WrongSuffix` }) });
  assert.equal(wrongSuffix.status, 401);
  console.log(`Fresh isolated installation ready at ${base} (${project}); full bootstrap password verified.`);
} else {
  const state = JSON.parse(await readFile(statePath, "utf8"));
  assert.match(state.project, /^enderchest-audit-[a-f0-9]{8}$/);
  assert.equal(path.resolve(state.root), path.resolve("backups", `audit-install-${state.project.slice(-8)}`));
  if (mode === "check") {
    const env = { ...process.env, TEST_BASE_URL: base, E2E_BASE_URL: base, E2E_ISOLATED: "yes", TEST_ADMIN_EMAIL: state.email, TEST_ADMIN_PASSWORD: state.password, LOGIN_RATE_LIMIT_MAX: "50" };
    run(process.execPath, ["--test", "tests/admin-api.test.mjs", "tests/storage-api.test.mjs", "tests/security-api.test.mjs"], env);
    run(process.execPath, ["tests/e2e-ui.mjs"], env);
    console.log("Isolated API/security/browser acceptance passed.");
  } else if (mode === "down") {
    run("docker", [...state.compose, "down", "--volumes", "--remove-orphans"]);
    console.log(`Removed disposable runtime resources for ${state.project}; test artifacts retained in ${state.root}.`);
  } else throw new Error("Usage: node tests/isolated-install.mjs <up|check|down>");
}
