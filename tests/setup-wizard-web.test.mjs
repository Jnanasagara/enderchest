import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
import path from "node:path";
import { test } from "node:test";
import { existsSync } from "node:fs";
import { chromium } from "playwright-core";
import { renderSetupEnv } from "../scripts/setup-wizard-core.mjs";

const browserPath=[process.env.CHROME_PATH,chromium.executablePath(),"/opt/brave.com/brave/brave","/usr/bin/chromium","C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"].find(value=>value && existsSync(value));

async function freePort() {
  const server = createServer();
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

test("web wizard creates a new setup and refuses to overwrite it", async () => {
  const root = path.resolve("backups", "setup-tests", randomUUID());
  await mkdir(path.join(root, "scripts"), { recursive: true });
  await mkdir(path.join(root, "docker"));
  await copyFile("scripts/setup-wizard.mjs", path.join(root, "scripts/setup-wizard.mjs"));
  await copyFile("scripts/setup-wizard-core.mjs", path.join(root, "scripts/setup-wizard-core.mjs"));
  await copyFile("docker/env.example", path.join(root, "docker/env.example"));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const args = [path.join(root, "scripts/setup-wizard.mjs"), "web"];
  const env = { ...process.env, ENDER_HOST_OS: "windows", ENDER_HOST_ROOT: "D:/EnderChest", ENDER_SETUP_PORT: String(port), ENDER_SETUP_BIND: "127.0.0.1" };
  const child = spawn(process.execPath, args, { cwd: root, env, stdio: "ignore" });
  try {
    let ready = false;
    for (let attempt = 0; attempt < 50; attempt++) {
      try { ready = (await fetch(`${base}/health`)).ok; if (ready) break; } catch { /* Starting. */ }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.ok(ready, "Wizard did not start");
    const form = await (await fetch(base)).text();
    const token = form.match(/name="token" value="([a-f0-9]+)"/)?.[1];
    assert.ok(token);
    if (process.env.TEST_SETUP_SCREENSHOT === "1") {
      const browser = await chromium.launch({ executablePath: browserPath, headless: true });
      try {
        for (const [name, width, height] of [["desktop", 1280, 800], ["mobile", 390, 844]]) {
          const page = await browser.newPage({ viewport: { width, height } });
          await page.goto(base);
          await page.screenshot({ path: path.resolve("backups", `setup-wizard-${name}.png`), fullPage: true });
          assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1));
          await page.close();
        }
      } finally { await browser.close(); }
    }
    const body = new URLSearchParams({ token, email: "admin@example.com", password: "ValidPass$#1234", confirmation: "wrong", storageRoot: "D:/Family Files" });
    const headers = { origin: base, "content-type": "application/x-www-form-urlencoded" };
    assert.equal((await fetch(`${base}/create`, { method: "POST", headers: { ...headers, origin: "http://attacker.invalid" }, body })).status, 404);
    assert.equal((await fetch(`${base}/create`, { method: "POST", headers, body })).status, 400);
    const browser = await chromium.launch({ executablePath: browserPath, headless: true });
    try {
      const page = await browser.newPage();
      await page.goto(base);
      await page.getByLabel("Email address").fill("admin@example.com");
      await page.getByLabel("Password", { exact: true }).fill("ValidPass$#1234");
      await page.getByLabel("Confirm password").fill("ValidPass$#1234");
      await page.getByLabel("Storage folder on this computer").fill("D:/Family Files");
      const responsePromise = page.waitForResponse(response => response.url() === `${base}/create`);
      await page.getByRole("button", { name: "Create server" }).click();
      const response = await responsePromise;
      assert.equal(response.status(), 200, `Browser form submission returned ${response.status()}: ${await response.text()} (Origin: ${await response.request().headerValue("origin")}, Fetch-Site: ${await response.request().headerValue("sec-fetch-site")})`);
      await page.getByRole("heading", { name: "Settings saved" }).waitFor();
    } finally { await browser.close(); }
    const exitCode = child.exitCode ?? await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("Wizard did not exit")), 5000);
      child.on("exit", code => { clearTimeout(timeout); resolve(code); });
    });
    assert.equal(exitCode, 0);
    const output = await readFile(path.join(root, "docker/.env.pending"), "utf8");
    assert.match(output, /^ENDER_STORAGE_ROOT="D:\/Family Files"$/m);
    assert.equal(await readFile(path.join(root, "docker/.setup-storage-path.pending"), "utf8"), "D:/Family Files");
    const retry = spawnSync(process.execPath, args, { cwd: root, env, encoding: "utf8" });
    assert.notEqual(retry.status, 0);
    assert.equal(await readFile(path.join(root, "docker/.env.pending"), "utf8"), output);

    if (process.env.TEST_DOCKER_SETUP === "1") {
      const config = spawnSync("docker", ["compose", "--env-file", path.join(root, "docker/.env.pending"), "-f", path.resolve("docker/docker-compose.yml"), "-f", path.resolve("docker/compose.install.yml"), "config", "--format", "json"], { encoding: "utf8" });
      assert.equal(config.status, 0, config.stderr);
      const parsed = JSON.parse(config.stdout);
      assert.equal(parsed.services.app.environment.BOOTSTRAP_ADMIN_PASSWORD, undefined);
      assert.equal(parsed.services["bootstrap-admin"].environment.BOOTSTRAP_ADMIN_PASSWORD, "ValidPass$$#1234");
      assert.ok(parsed.services.garage.volumes.some(volume => volume.type === "bind" && volume.source === "D:/Family Files/objects"));
      const valueCompose = path.join(root, "docker/compose-values.yml");
      await writeFile(valueCompose, 'services:\n  value:\n    image: node:22-bookworm\n    environment:\n      TEST_VALUE: ${BOOTSTRAP_ADMIN_PASSWORD}\n    command: ["node", "-p", "process.env.TEST_VALUE"]\n');
      const project = `enderchest-setup-test-${randomUUID().slice(0, 8)}`;
      const args = ["compose", "-p", project, "--env-file", path.join(root, "docker/.env.pending"), "-f", valueCompose];
      try {
        const actual = spawnSync("docker", [...args, "run", "--rm", "--no-deps", "value"], { encoding: "utf8" });
        assert.equal(actual.status, 0, actual.stderr);
        assert.equal(actual.stdout.trim(), "ValidPass$#1234");
      } finally {
        spawnSync("docker", [...args, "down"], { encoding: "utf8" });
      }
    }
  } finally {
    if (child.exitCode === null) child.kill();
  }
});

test("Linux web wizard saves settings from a browser form", async () => {
  const root = path.resolve("backups", "setup-tests", randomUUID());
  await mkdir(path.join(root, "scripts"), { recursive: true });
  await mkdir(path.join(root, "docker"));
  await copyFile("scripts/setup-wizard.mjs", path.join(root, "scripts/setup-wizard.mjs"));
  await copyFile("scripts/setup-wizard-core.mjs", path.join(root, "scripts/setup-wizard-core.mjs"));
  await copyFile("docker/env.example", path.join(root, "docker/env.example"));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [path.join(root, "scripts/setup-wizard.mjs"), "web"], {
    cwd: root,
    env: { ...process.env, ENDER_HOST_OS: "linux", ENDER_HOST_ROOT: "/srv/enderchest", ENDER_SETUP_PORT: String(port), ENDER_SETUP_BIND: "127.0.0.1" },
    stdio: "ignore",
  });
  try {
    let ready = false;
    for (let attempt = 0; attempt < 50; attempt++) {
      try { ready = (await fetch(`${base}/health`)).ok; if (ready) break; } catch { /* Starting. */ }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.ok(ready, "Linux wizard did not start");
    const browser = await chromium.launch({ executablePath: browserPath, headless: true });
    try {
      const page = await browser.newPage();
      await page.goto(base);
      await page.getByLabel("Email address").fill("linux-admin@example.com");
      await page.getByLabel("Password", { exact: true }).fill("ValidPass$#1234");
      await page.getByLabel("Confirm password").fill("ValidPass$#1234");
      await page.getByLabel("Storage folder on this computer").fill("/srv/enderchest-files");
      const responsePromise = page.waitForResponse(response => response.url() === `${base}/create`);
      await page.getByRole("button", { name: "Create server" }).click();
      assert.equal((await responsePromise).status(), 200);
      await page.getByRole("heading", { name: "Settings saved" }).waitFor();
    } finally { await browser.close(); }
    assert.equal(await readFile(path.join(root, "docker/.setup-storage-path.pending"), "utf8"), "/srv/enderchest-files");
    assert.match(await readFile(path.join(root, "docker/.env.pending"), "utf8"), /^ENDER_STORAGE_ROOT="\/srv\/enderchest-files"$/m);
  } finally {
    if (child.exitCode === null) child.kill();
  }
});

for (const sidecar of [true, false]) test(`explicit pending-storage correction preserves credentials with ${sidecar ? "existing" : "missing"} storage record`, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "enderchest-pending-edit-"));
  await mkdir(path.join(root, "scripts"));
  await mkdir(path.join(root, "docker"));
  for (const file of ["setup-wizard.mjs", "setup-wizard-core.mjs"]) await copyFile(`scripts/${file}`, path.join(root, "scripts", file));
  await copyFile("docker/env.example", path.join(root, "docker/env.example"));
  const original = renderSetupEnv(await readFile("docker/env.example", "utf8"), { email: "old-admin@example.com", password: "OriginalPass#1234", storageRoot: "D:/Rejected Folder" });
  await writeFile(path.join(root, "docker/.env.pending"), original);
  if (sidecar) await writeFile(path.join(root, "docker/.setup-storage-path.pending"), "D:/Rejected Folder");
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const args = [path.join(root, "scripts/setup-wizard.mjs"), "web", "--edit-pending"];
  const env = { ...process.env, ENDER_HOST_OS: "windows", ENDER_HOST_ROOT: "D:/EnderChest", ENDER_SETUP_PORT: String(port), ENDER_SETUP_BIND: "127.0.0.1" };
  const child = spawn(process.execPath, args, { env, stdio: "ignore" });
  try {
    let ready = false;
    for (let attempt = 0; attempt < 50; attempt++) {
      try { ready = (await fetch(`${base}/health`)).ok; if (ready) break; } catch { /* Starting. */ }
      if (child.exitCode !== null) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.ok(ready, "Pending correction wizard must start");
    const form = await (await fetch(base)).text();
    assert.doesNotMatch(form, /OriginalPass|name="password"|name="email"/);
    if (sidecar) assert.match(form, /Rejected Folder/);
    const token = form.match(/name="token" value="([a-f0-9]+)"/)?.[1];
    const response = await fetch(`${base}/create`, { method: "POST", headers: { origin: base, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token, storageRoot: "D:/Corrected Folder" }) });
    assert.equal(response.status, 200, await response.text());
    const next = await readFile(path.join(root, "docker/.env.pending"), "utf8");
    assert.equal(next, original.replace(/^ENDER_STORAGE_ROOT=.*$/m, 'ENDER_STORAGE_ROOT="D:/Corrected Folder"'));
    assert.equal(await readFile(path.join(root, "docker/.setup-storage-path.pending"), "utf8"), "D:/Corrected Folder");
    if (child.exitCode === null) await new Promise(resolve => child.once("exit", resolve));
    await writeFile(path.join(root, "docker/.env"), "finalized-configuration");
    const retry = spawnSync(process.execPath, args, { env, encoding: "utf8" });
    assert.notEqual(retry.status, 0);
    assert.equal(await readFile(path.join(root, "docker/.env"), "utf8"), "finalized-configuration");
    assert.equal(await readFile(path.join(root, "docker/.env.pending"), "utf8"), next);
  } finally {
    if (child.exitCode === null) child.kill();
    await rm(root, { recursive: true, force: true });
  }
});
