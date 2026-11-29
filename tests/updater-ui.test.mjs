import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { chromium } from "playwright-core";
import { createGateway } from "../updater/gateway.mjs";
import { initializeGatewayState } from "../updater/gateway-state.mjs";
import { atomicWriteJson } from "../updater/state.mjs";

const iso = value => new Date(value).toISOString();
const browserPath = [process.env.CHROME_PATH, chromium.executablePath(), "/opt/brave.com/brave/brave",
  "/usr/bin/chromium", "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"].find(path => path && existsSync(path));

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return "http://127.0.0.1:" + server.address().port;
}

async function fixture(t) {
  const bundle = await build({
    stdin: {
      contents: `
        import { createRoot } from "react-dom/client";
        import AdminClient from "./app/admin/admin-client";
        import UpdateNotice from "./app/ui/update-notice";
        createRoot(document.getElementById("root")).render(<>
          <UpdateNotice />
          {location.pathname === "/admin" ? <AdminClient publicAppUrl={null} />
            : <main><h1>Public share</h1><label>Draft <input /></label></main>}
        </>);
      `,
      resolveDir: process.cwd(), loader: "tsx", sourcefile: "updater-browser-fixture.tsx",
    },
    bundle: true, write: false, jsx: "automatic",
    define: { "process.env.NODE_ENV": '"production"', "process.env": "{}" },
  }).then(result => result.outputFiles[0].contents);
  const css = await readFile("app/globals.css");
  const root = await mkdtemp(join(tmpdir(), "ender-update-browser-"));
  const [statusRoot, stateRoot] = ["status", "gateway"].map(name => join(root, name));
  const installationId = randomUUID();
  const now = Date.now();
  const version = "0.1.6";
  const release = {
    version, notes: "Signed fixture release notes.", publishedAt: iso(now - 86_400_000),
    deadline: iso(now + 6 * 86_400_000),
  };
  let snapshot = {
    configured: true, installationId, availability: "ready",
    currentVersion: "0.1.5", catalogStatus: "checked", message: null,
    checkedAt: iso(now), lastCheckError: null, latestRelease: { ...release, compatibility: "compatible" },
    availableRelease: release, automaticRelease: { version, deadline: release.deadline },
    backupDirectory: "/display-only/EnderChestBackups", activeJob: null, history: [],
  };
  const posts = [];
  let postStatus = 202;
  const backend = createServer(async (req, res) => {
    if (req.url === "/api/admin/updates") {
      res.setHeader("content-type", "application/json");
      if (req.method === "POST") {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks));
        posts.push({ body, headers: req.headers });
        res.statusCode = postStatus;
        const result = postStatus === 202 ? { jobId: body.jobId } : { error: "This update request ID has already been processed." };
        res.end(JSON.stringify(result));
      } else {
        res.end(JSON.stringify(snapshot));
      }
    } else if (req.url === "/api/admin/users") {
      res.setHeader("content-type", "application/json");
      res.end("[]");
    } else if (req.url === "/fixture.js") {
      res.setHeader("content-type", "text/javascript");
      res.end(bundle);
    } else if (req.url === "/fixture.css") {
      res.setHeader("content-type", "text/css");
      res.end(css);
    } else if (req.url === "/enderchest-mark.png") {
      res.setHeader("content-type", "image/png");
      res.end(await readFile("public/enderchest-mark.png"));
    } else {
      res.setHeader("content-type", "text/html");
      res.setHeader("set-cookie", "csrf=fixture; SameSite=Lax; Path=/");
      res.end(`<!doctype html><html lang="en"><title>Updates UI fixture</title>
        <meta name="viewport" content="width=device-width,initial-scale=1">
        <link rel="stylesheet" href="/fixture.css">
        <div id="root"></div><script src="/fixture.js"></script></html>`);
    }
  });
  let gateway, browser;
  t.after(async () => {
    await browser?.close();
    if (backend.listening) await new Promise(resolve => { backend.close(resolve); backend.closeAllConnections(); });
    gateway?.closeAllConnections();
    await gateway?.closeGateway();
    await rm(root, { recursive: true, force: true });
  });
  await Promise.all([mkdir(statusRoot), mkdir(stateRoot)]);
  await initializeGatewayState(stateRoot);
  const put = (file, data) => atomicWriteJson(join(statusRoot, file), data);
  const notice = (maintenance, startsAt = null) => put("public-notice.json", { maintenance, startsAt });
  const setSnapshot = async fields => {
    snapshot = { ...snapshot, ...fields };
    await put("snapshot.json", snapshot);
  };
  await Promise.all([notice(false), setSnapshot({}), put("status-auth.json", {})]);
  gateway = await createGateway({
    backend: await listen(backend), statusRoot, stateRoot, installationId, controlSecret: "a".repeat(64),
  });
  const base = await listen(gateway);
  browser = await chromium.launch({ executablePath: browserPath, headless: true });
  return {
    browser, base, now, version, notice, posts, setSnapshot, setPostStatus: status => { postStatus = status; },
    setGrant: (jobId, token) => put("status-auth.json", token ? {
      [jobId]: [{ hash: createHash("sha256").update(token).digest("hex"), expiresAt: iso(now + 72 * 3_600_000) }],
    } : {}),
    stopApp: () => new Promise(resolve => { backend.close(resolve); backend.closeAllConnections(); }),
  };
}

function visible(locator) {
  return locator.waitFor({ state: "visible", timeout: 8000 });
}

async function capture(page, name) {
  const directory = process.env.ENDER_TEST_SCREENSHOT_DIR;
  if (!directory) return;
  await mkdir(directory, { recursive: true });
  await page.screenshot({ path: join(directory, name + ".png"), fullPage: true });
}

test("desktop Updates requires exact confirmation and preserves protected progress through a gateway-only reload", {
  skip: !browserPath && "A local Chromium browser is required", timeout: 45_000,
}, async t => {
  const f = await fixture(t);
  const context = await f.browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  const pageErrors = [];
  page.on("pageerror", error => pageErrors.push(error.message));
  const navigation = await page.goto(f.base + "/admin");
  assert.equal(navigation.status(), 200);
  assert.deepEqual(pageErrors, []);
  await page.getByRole("button", { name: "Updates", exact: true }).click({ timeout: 8000 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 1440);
  await visible(page.getByText("Signed fixture release notes."));
  await visible(page.getByText("/display-only/EnderChestBackups"));
  await visible(page.getByText(/automatic installation/i).first());
  await capture(page, "desktop-updates");
  const update = page.getByRole("button", { name: "Update now", exact: true });
  await update.click();
  const dialog = page.getByRole("dialog", { name: "Install v0.1.6?" });
  await visible(dialog);
  assert.equal(await page.evaluate(() => document.activeElement.textContent.trim()), "Back");
  await capture(page, "desktop-confirmation");
  assert.equal(f.posts.length, 0);
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  assert.equal(f.posts.length, 0);
  await update.click();
  const [approval] = await Promise.all([
    page.waitForResponse(response => response.url().endsWith("/api/admin/updates") && response.request().method() === "POST"),
    dialog.getByRole("button", { name: "Install v0.1.6", exact: true }).click(),
  ]);
  assert.equal(approval.status(), 202);
  await visible(page.getByText(/waiting for the updater/i).first());
  assert.equal(f.posts.length, 1);
  const { body, headers } = f.posts[0];
  assert.deepEqual(body, { command: "install", jobId: body.jobId, targetVersion: f.version });
  assert.equal(headers["x-csrf-token"], "fixture");
  const token = /^Bearer (\S+)$/.exec(headers.authorization)?.[1];
  assert.equal(token?.length, 43);
  assert.equal(await page.evaluate(token => Object.values(sessionStorage).some(value => value.includes(token)), token), true);
  assert.equal(await page.evaluate(token => Object.values(localStorage).some(value => value.includes(token)), token), false);

  const job = { id: body.jobId, targetVersion: f.version, phase: "pull", trigger: "administrator",
    createdAt: iso(f.now), updatedAt: iso(f.now) };
  await Promise.all([f.setSnapshot({ activeJob: job }), f.setGrant(job.id, token)]);
  await visible(page.getByText("Downloading verified release", { exact: true }));
  await f.notice(true);
  await f.setSnapshot({ activeJob: { ...job, phase: "backup" } });
  await f.stopApp();
  await visible(page.getByText("Creating and verifying backup", { exact: true }));
  const protectedRead = page.waitForRequest(req => req.url().endsWith("/__enderchest/update-status/" + job.id));
  assert.equal((await page.reload()).status(), 503);
  const statusRead = await protectedRead;
  assert.equal((await statusRead.allHeaders()).authorization, "Bearer " + token);
  assert.doesNotMatch(page.url() + await page.content(), new RegExp(token));
  await visible(page.getByText("Version 0.1.6 · Creating and verifying backup", { exact: true }));
  await capture(page, "maintenance-progress");
  await f.setGrant(job.id, null);
  await visible(page.getByText("Progress access expired or was revoked."));
  assert.deepEqual(pageErrors, []);

  const anonymous = await f.browser.newPage();
  const privateRequests = [];
  anonymous.on("request", req => { if (req.url().includes("/update-status/")) privateRequests.push(req.url()); });
  assert.equal((await anonymous.goto(f.base + "/public")).status(), 503);
  await visible(anonymous.getByText("Maintenance is in progress. Please try again shortly."));
  assert.doesNotMatch(await anonymous.locator("body").innerText(), /0\.1\.6|Backup|revoked/);
  assert.deepEqual(privateRequests, []);
});

test("mobile automatic deadline and generic maintenance countdown preserve a public form", {
  skip: !browserPath && "A local Chromium browser is required", timeout: 35_000,
}, async t => {
  const f = await fixture(t);
  const context = await f.browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const admin = await context.newPage();
  await admin.goto(f.base + "/admin");
  await admin.getByRole("button", { name: "Updates", exact: true }).click();
  await visible(admin.getByText(/6 days/i));
  for (const width of [320, 390, 768, 1024]) {
    await admin.setViewportSize({ width, height: 844 });
    assert.equal(await admin.evaluate(() => document.documentElement.scrollWidth), width);
  }
  await admin.setViewportSize({ width: 390, height: 844 });
  await capture(admin, "mobile-updates");
  const publicPage = await context.newPage();
  await publicPage.clock.install({ time: new Date(f.now) });
  await f.notice(false, iso(f.now + 300_000));
  await publicPage.goto(f.base + "/public");
  const draft = publicPage.getByRole("textbox", { name: "Draft" });
  await draft.fill("Preserve this upload form draft");
  await visible(publicPage.getByRole("status").getByText("Maintenance starts in"));
  await capture(publicPage, "mobile-public-countdown");
  const before = await publicPage.locator("time").innerText();
  await publicPage.clock.runFor(2_000);
  assert.notEqual(await publicPage.locator("time").innerText(), before);
  await f.notice(true);
  await publicPage.clock.runFor(15_000);
  await visible(publicPage.getByRole("status").getByText("Maintenance is in progress."));
  assert.equal(await draft.inputValue(), "Preserve this upload form draft");
  assert.equal(publicPage.url(), f.base + "/public");
});

test("a processed approval conflict retains the same bearer and the dashboard discloses incompatible releases", {
  skip: !browserPath && "A local Chromium browser is required", timeout: 30_000,
}, async t => {
  const f = await fixture(t);
  await f.setSnapshot({
    latestRelease: { version: "0.1.7", notes: "Newer updater required.", publishedAt: iso(f.now),
      compatibility: "manual", reason: "updater" },
    history: [{ id: randomUUID(), targetVersion: "0.1.5", trigger: "deadline", phase: "completed",
      createdAt: iso(f.now), updatedAt: iso(f.now) }],
  });
  const page = await f.browser.newPage();
  await page.goto(f.base + "/admin");
  await page.getByRole("button", { name: "Updates", exact: true }).click({ timeout: 8000 });
  await visible(page.getByText("Manual upgrade required for the latest release"));
  await visible(page.getByText("This release needs a newer updater on the host."));
  await visible(page.getByText("Automatic deadline", { exact: true }));
  assert.equal(await page.getByText("Up to date", { exact: true }).count(), 0);
  await page.getByRole("button", { name: "Check for updates", exact: true }).click();
  await visible(page.getByText("Update check requested.", { exact: true }));
  assert.deepEqual(f.posts[0].body, { command: "check", jobId: f.posts[0].body.jobId });
  assert.equal(f.posts[0].headers.authorization, undefined);

  f.setPostStatus(409);
  await page.getByRole("button", { name: "Update now" }).click();
  await page.getByRole("button", { name: "Install v0.1.6" }).click();
  await visible(page.getByText("This update request ID has already been processed."));
  const { body, headers } = f.posts[1];
  const token = headers.authorization.slice(7);
  assert.equal(await page.evaluate(token => Object.values(sessionStorage).some(value => value.includes(token)), token), true);
  await Promise.all([f.setSnapshot({ activeJob: { id: body.jobId, targetVersion: f.version, phase: "pull", trigger: "administrator",
    createdAt: iso(f.now), updatedAt: iso(f.now) } }), f.setGrant(body.jobId, token)]);
  await visible(page.getByText("Downloading verified release", { exact: true }));
});
