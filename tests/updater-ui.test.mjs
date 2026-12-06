import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, readdir, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { chromium } from "playwright-core";
import { createGateway } from "../updater/gateway.mjs";
import { initializeGatewayState } from "../updater/gateway-state.mjs";
import { atomicWriteJson, enqueueRequest, readRequest } from "../updater/state.mjs";

const iso = value => new Date(value).toISOString();
const storageKey = "enderchest.update-progress.v1";
const submissionKey = "enderchest.update-submission.v1";
const browserPath = [process.env.CHROME_PATH, chromium.executablePath(), "/opt/brave.com/brave/brave",
  "/usr/bin/chromium", "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"].find(path => path && existsSync(path));

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return "http://127.0.0.1:" + server.address().port;
}

async function fixture(t, { persistQueue = false } = {}) {
  const bundle = await build({
    stdin: {
      contents: `
        import { createRoot } from "react-dom/client";
        import AdminClient from "./app/admin/admin-client";
        import UpdateNotice from "./app/ui/update-notice";
        createRoot(document.getElementById("root")).render(<>
          <UpdateNotice />
          {location.pathname === "/admin" ? <AdminClient publicAppUrl={null} />
            : <main style={{minHeight:"1850px",paddingTop:"920px"}}><h1>Public share</h1><label>Draft <input /></label></main>}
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
  const requests = join(root, "requests");
  const installationId = randomUUID();
  const actorUserId = randomUUID();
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
  let conflict = null;
  let deniedStatus = null;
  let dropNextResponse = false;
  const backend = createServer(async (req, res) => {
    if (req.url === "/api/admin/updates") {
      res.setHeader("content-type", "application/json");
      if (req.method === "POST") {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks));
        posts.push({ body, headers: req.headers });
        if (deniedStatus) {
          res.statusCode = deniedStatus;
          res.end(JSON.stringify({ error: deniedStatus === 401 ? "Unauthorized" : "CSRF validation failed" }));
          return;
        }
        if (conflict) {
          res.statusCode = 409;
          res.end(JSON.stringify(conflict));
          return;
        }
        if (persistQueue) {
          const entry = { ...body, actorUserId, requestedAt: iso(Date.now()),
            statusTokenHash: createHash("sha256").update(req.headers.authorization.slice(7)).digest("hex") };
          try {
            await enqueueRequest(requests, entry);
          } catch (error) {
            if (error.code !== "EEXIST") throw error;
            const original = await readRequest(requests, entry.jobId + ".json");
            assert.deepEqual(original, { ...entry, requestedAt: original.requestedAt });
          }
          if (dropNextResponse) {
            dropNextResponse = false;
            res.destroy();
            return;
          }
        }
        res.statusCode = 202;
        res.end(JSON.stringify({ jobId: body.jobId }));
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
    } else if (req.url === "/fonts/overpass-latin.woff2") {
      res.setHeader("content-type", "font/woff2");
      res.end(await readFile("public/fonts/overpass-latin.woff2"));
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
  await Promise.all([mkdir(statusRoot), mkdir(stateRoot), mkdir(requests)]);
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
    browser, base, now, version, notice, posts, setSnapshot, setConflict: value => { conflict = value; },
    denyPost: status => { deniedStatus = status; },
    dropNextResponse: () => { dropNextResponse = true; },
    queued: () => readdir(requests),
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
  await publicPage.goto(f.base + "/public");
  const draft = publicPage.getByRole("textbox", { name: "Draft" });
  await draft.fill("Preserve this upload form draft");
  await publicPage.evaluate(() => scrollTo(0, 900));
  assert.ok(await publicPage.evaluate(() => scrollY) > 300);
  await f.notice(false, iso(f.now + 300_000));
  await publicPage.clock.fastForward(16_000);
  const warning = publicPage.getByRole("status").getByText("Maintenance starts in");
  await visible(warning);
  assert.ok((await warning.boundingBox()).y >= 0);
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

  f.setConflict({ code: "request-processed", error: "This update request ID has already been processed." });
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

test("a definitive conflict restores the previous grant and permits an exact new confirmation", {
  skip: !browserPath && "A local Chromium browser is required", timeout: 30_000,
}, async t => {
  const f = await fixture(t);
  const token = randomBytes(32).toString("base64url");
  const prior = { id: randomUUID(), targetVersion: "0.1.5", trigger: "administrator", phase: "completed",
    createdAt: iso(f.now - 86_400_000), updatedAt: iso(f.now) };
  const held = { jobId: prior.id, token, requestedAt: f.now, observed: true };
  await Promise.all([f.setSnapshot({ history: [prior] }), f.setGrant(prior.id, token)]);
  const page = await f.browser.newPage();
  await page.addInitScript(({ key, held }) => sessionStorage.setItem(key, JSON.stringify(held)), { key: storageKey, held });
  await page.goto(f.base + "/admin");
  await page.getByRole("button", { name: "Updates", exact: true }).click();
  await visible(page.locator(".update-job-status").getByText("Completed", { exact: true }));
  await page.getByRole("button", { name: "Update now" }).click();
  const release = { version: "0.1.7", notes: "New signed target.", publishedAt: iso(f.now), deadline: iso(f.now + 7 * 86_400_000) };
  await f.setSnapshot({ availableRelease: release, latestRelease: { ...release, compatibility: "compatible" } });
  f.setConflict({ code: "request-rejected", error: "Check for updates and confirm the currently available version." });
  await page.getByRole("button", { name: "Install v0.1.6", exact: true }).click();
  await visible(page.getByRole("alert").getByText("Check for updates and confirm the currently available version."));
  assert.deepEqual(await page.evaluate(key => JSON.parse(sessionStorage.getItem(key)), storageKey), held);
  await visible(page.locator(".update-job-status").getByText("Completed", { exact: true }));
  await visible(page.getByText("Compatible release v0.1.7", { exact: true }));
  assert.equal(await page.getByText(/waiting for the updater/i).count(), 0);
  await page.getByRole("button", { name: "Update now" }).click();
  await visible(page.getByRole("dialog", { name: "Install v0.1.7?" }));
  assert.equal(f.posts.length, 1);
});

test("late automatic watch grants reach the open admin and gateway pages without another approval or reload", {
  skip: !browserPath && "A local Chromium browser is required", timeout: 35_000,
}, async t => {
  const f = await fixture(t);
  const job = { id: randomUUID(), targetVersion: f.version, trigger: "deadline", phase: "pull",
    createdAt: iso(f.now), updatedAt: iso(f.now) };
  await f.setSnapshot({ activeJob: job });
  const context = await f.browser.newContext();
  const admin = await context.newPage();
  await admin.clock.install({ time: new Date(f.now) });
  await admin.goto(f.base + "/admin");
  await admin.getByRole("button", { name: "Updates", exact: true }).click();
  await admin.getByRole("button", { name: "Track progress during maintenance", exact: true }).click();
  await visible(admin.getByText(/waiting for the updater/i));
  const candidate = await admin.evaluate(key => sessionStorage.getItem(key), submissionKey);
  const gatewayPage = await context.newPage();
  await gatewayPage.addInitScript(({ key, candidate }) => sessionStorage.setItem(key, candidate), { key: submissionKey, candidate });
  await gatewayPage.clock.install({ time: new Date(f.now) });
  await f.notice(true);
  assert.equal((await gatewayPage.goto(f.base + "/admin")).status(), 503);
  await visible(gatewayPage.getByText(/waiting for the updater/i));
  const statusPath = "/__enderchest/update-status/" + job.id;
  for (const page of [admin, gatewayPage]) {
    await Promise.all([
      page.waitForResponse(response => response.url().endsWith(statusPath) && response.status() === 401, { timeout: 8000 }),
      page.clock.fastForward(35_000),
    ]);
    await visible(page.getByText(/waiting for the updater/i));
  }
  const token = JSON.parse(candidate).capability.token;
  assert.equal(f.posts.length, 1);
  assert.deepEqual(f.posts[0].body, { command: "watch", jobId: f.posts[0].body.jobId, targetJobId: job.id });
  await Promise.all([f.setGrant(job.id, token), f.setSnapshot({
    activeJob: { ...job, phase: "backup", deadline: "2026-11-29T18:20:00.000Z" },
  })]);
  for (const page of [admin, gatewayPage]) {
    await Promise.all([
      page.waitForResponse(response => response.url().endsWith(statusPath) && response.status() === 200, { timeout: 8000 }),
      page.clock.fastForward(11_000),
    ]);
    await visible(page.getByText(/creating and verifying backup/i));
  }
  assert.equal(f.posts.length, 1);
});

test("deadline and history start use the configured host zone even in a different browser zone", {
  skip: !browserPath && "A local Chromium browser is required", timeout: 30_000,
}, async t => {
  const f = await fixture(t);
  const deadline = "2026-11-29T18:20:00.000Z";
  const started = "2026-11-29T19:22:00.000Z";
  const prior = { id: randomUUID(), targetVersion: "0.1.5", trigger: "deadline", phase: "completed",
    createdAt: started, updatedAt: "2026-11-29T21:23:00.000Z", deadline };
  await f.setSnapshot({ timeZone: "America/New_York", automaticRelease: { version: f.version, deadline }, history: [prior] });
  const page = await f.browser.newPage({ locale: "en-US", timezoneId: "Pacific/Auckland" });
  await page.goto(f.base + "/admin");
  await page.getByRole("button", { name: "Updates", exact: true }).click();
  const schedule = page.getByRole("region", { name: "Automatic installation" });
  await visible(schedule.getByText("America/New_York", { exact: true }));
  assert.match(await schedule.locator(`.update-deadline-absolute[datetime="${deadline}"]`).innerText(), /1:20\s*PM/);
  const history = page.getByRole("region", { name: "Update history" });
  await visible(history.getByText("Started", { exact: true }));
  await visible(history.getByText("Deadline", { exact: true }));
  assert.match(await history.locator(`time[datetime="${started}"]`).innerText(), /2:22\s*PM/);
  assert.match(await history.locator(`time[datetime="${deadline}"]`).innerText(), /1:20\s*PM/);
});

for (const loss of ["before enqueue", "after enqueue"]) {
  test(`an approval response lost ${loss} can retry its original request after reload`, {
    skip: !browserPath && "A local Chromium browser is required", timeout: 35_000,
  }, async t => {
    const f = await fixture(t, { persistQueue: true });
    const token = randomBytes(32).toString("base64url");
    const prior = { id: randomUUID(), targetVersion: "0.1.5", trigger: "administrator", phase: "completed",
      createdAt: iso(f.now - 86_400_000), updatedAt: iso(f.now) };
    const held = { jobId: prior.id, token, requestedAt: f.now, observed: true };
    await Promise.all([f.setSnapshot({ history: [prior] }), f.setGrant(prior.id, token)]);
    const page = await f.browser.newPage();
    await page.addInitScript(({ key, held }) => {
      if (!sessionStorage.getItem(key)) sessionStorage.setItem(key, JSON.stringify(held));
    }, { key: storageKey, held });
    await page.clock.install({ time: new Date(f.now) });
    let firstAttempt;
    if (loss === "before enqueue") {
      await page.route("**/api/admin/updates", async route => {
        if (route.request().method() !== "POST" || firstAttempt) return route.continue();
        firstAttempt = { body: route.request().postDataJSON(), authorization: route.request().headers().authorization };
        return route.abort("failed");
      });
    } else {
      f.dropNextResponse();
    }
    await page.goto(f.base + "/admin");
    await page.getByRole("button", { name: "Updates", exact: true }).click();
    await visible(page.locator(".update-job-status").getByText("Completed", { exact: true }));
    await page.getByRole("button", { name: "Update now", exact: true }).click();
    await page.getByRole("button", { name: "Install v0.1.6", exact: true }).click();
    await visible(page.getByText(/request result is unknown/i));
    if (loss === "after enqueue") firstAttempt = { body: f.posts[0].body, authorization: f.posts[0].headers.authorization };
    assert.deepEqual(await f.queued(), loss === "before enqueue" ? [] : [firstAttempt.body.jobId + ".json"]);
    await page.clock.fastForward(35_000);
    await page.reload();
    await page.getByRole("button", { name: "Updates", exact: true }).click();
    const retry = page.getByRole("button", { name: "Retry v0.1.6 approval", exact: true });
    await visible(retry);
    await visible(page.getByText(/request result is unknown/i));
    assert.deepEqual(await page.evaluate(key => JSON.parse(sessionStorage.getItem(key)), storageKey), held);
    const [reply] = await Promise.all([
      page.waitForResponse(response => response.url().endsWith("/api/admin/updates") && response.request().method() === "POST"),
      retry.click(),
    ]);
    assert.equal(reply.status(), 202);
    await visible(page.getByText(/waiting for the updater/i));
    assert.deepEqual(await page.evaluate(key => JSON.parse(sessionStorage.getItem(key)), storageKey), held);
    const retried = f.posts.at(-1);
    assert.deepEqual(retried.body, firstAttempt.body);
    assert.equal(retried.headers.authorization, firstAttempt.authorization);
    assert.equal(retried.headers["x-csrf-token"], "fixture");
    assert.deepEqual(await f.queued(), [firstAttempt.body.jobId + ".json"]);
    assert.equal(f.posts.length, loss === "before enqueue" ? 1 : 2);
  });
}

test("an unconfirmed install can gain protected status on the read-only maintenance page without a retry", {
  skip: !browserPath && "A local Chromium browser is required", timeout: 35_000,
}, async t => {
  const f = await fixture(t, { persistQueue: true });
  const page = await f.browser.newPage();
  await page.clock.install({ time: new Date(f.now) });
  f.dropNextResponse();
  await page.goto(f.base + "/admin");
  await page.getByRole("button", { name: "Updates", exact: true }).click();
  await page.getByRole("button", { name: "Update now", exact: true }).click();
  await page.getByRole("button", { name: "Install v0.1.6", exact: true }).click();
  await visible(page.getByText(/request result is unknown/i));
  const { body, headers } = f.posts[0];
  const token = headers.authorization.slice(7);
  await f.notice(true);
  await f.stopApp();
  assert.equal((await page.reload()).status(), 503);
  await visible(page.getByText(/request result is unknown/i));
  assert.equal(await page.getByRole("button", { name: /retry/i }).count(), 0);
  await page.clock.fastForward(35_000);
  await Promise.all([f.setGrant(body.jobId, token), f.setSnapshot({
    activeJob: { id: body.jobId, targetVersion: f.version, trigger: "administrator", phase: "backup",
      createdAt: iso(f.now), updatedAt: iso(f.now) },
  })]);
  await page.clock.runFor(11_000);
  await visible(page.getByText(/creating and verifying backup/i));
  assert.equal(await page.evaluate(key => JSON.parse(sessionStorage.getItem(key)).observed, storageKey), true);
  assert.equal(f.posts.length, 1);
  assert.doesNotMatch(page.url() + await page.content(), new RegExp(token));
});

for (const deniedStatus of [401, 403]) {
  test(`a retry-local ${deniedStatus} preserves an earlier lost approval through reload and protected status`, {
    skip: !browserPath && "A local Chromium browser is required", timeout: 35_000,
  }, async t => {
    const f = await fixture(t, { persistQueue: true });
    const held = { jobId: randomUUID(), token: randomBytes(32).toString("base64url"), requestedAt: f.now, observed: true };
    const page = await f.browser.newPage();
    await page.addInitScript(({ key, held }) => {
      if (!sessionStorage.getItem(key)) sessionStorage.setItem(key, JSON.stringify(held));
    }, { key: storageKey, held });
    f.dropNextResponse();
    await page.goto(f.base + "/admin");
    await page.getByRole("button", { name: "Updates", exact: true }).click();
    await page.getByRole("button", { name: "Update now", exact: true }).click();
    await page.getByRole("button", { name: "Install v0.1.6", exact: true }).click();
    await visible(page.getByText(/request result is unknown/i));
    const initial = f.posts[0];
    const candidate = await page.evaluate(key => sessionStorage.getItem(key), submissionKey);
    f.denyPost(deniedStatus);
    await page.getByRole("button", { name: "Retry v0.1.6 approval", exact: true }).click();
    await visible(page.getByRole("alert").getByText(deniedStatus === 401 ? /Unauthorized/i : /CSRF validation failed/i));
    assert.equal(await page.evaluate(key => sessionStorage.getItem(key), submissionKey), candidate);
    assert.deepEqual(await page.evaluate(key => JSON.parse(sessionStorage.getItem(key)), storageKey), held);
    assert.deepEqual(f.posts[1].body, initial.body);
    assert.deepEqual(await f.queued(), [initial.body.jobId + ".json"]);
    await page.reload();
    await page.getByRole("button", { name: "Updates", exact: true }).click();
    await visible(page.getByRole("button", { name: "Retry v0.1.6 approval", exact: true }));
    const token = initial.headers.authorization.slice(7);
    await Promise.all([f.setGrant(initial.body.jobId, token), f.setSnapshot({
      activeJob: { id: initial.body.jobId, targetVersion: f.version, trigger: "administrator", phase: "pull",
        createdAt: iso(f.now), updatedAt: iso(f.now) },
    })]);
    await visible(page.getByText("Downloading verified release", { exact: true }));
    await page.waitForFunction(({ key, token }) => JSON.parse(sessionStorage.getItem(key))?.token === token,
      { key: storageKey, token });
    assert.equal(await page.evaluate(key => sessionStorage.getItem(key), submissionKey), null);
  });
}

test("a watch republished without an aged receipt keeps its prior grant and allows explicit access recovery", {
  skip: !browserPath && "A local Chromium browser is required", timeout: 35_000,
}, async t => {
  const f = await fixture(t, { persistQueue: true });
  const target = { id: randomUUID(), targetVersion: f.version, trigger: "deadline", phase: "pull",
    createdAt: iso(f.now), updatedAt: iso(f.now) };
  const held = { jobId: randomUUID(), token: randomBytes(32).toString("base64url"), requestedAt: f.now, observed: true };
  const watched = { request: { command: "watch", jobId: randomUUID(), targetJobId: target.id },
    capability: { jobId: target.id, token: randomBytes(32).toString("base64url"),
      requestedAt: f.now - 3 * 86_400_000, observed: false, command: "watch" } };
  await Promise.all([f.setSnapshot({ activeJob: target }), f.setGrant(held.jobId, held.token)]);
  const page = await f.browser.newPage();
  await page.addInitScript(({ key, watchedKey, held, watched }) => {
    sessionStorage.setItem(key, JSON.stringify(held));
    sessionStorage.setItem(watchedKey, JSON.stringify(watched));
  }, { key: storageKey, watchedKey: submissionKey, held, watched });
  await page.goto(f.base + "/admin");
  await page.getByRole("button", { name: "Updates", exact: true }).click();
  await page.getByRole("button", { name: "Retry progress request", exact: true }).click();
  await visible(page.getByText(/waiting for the updater/i));
  assert.deepEqual(f.posts[0].body, watched.request);
  assert.deepEqual(await page.evaluate(key => JSON.parse(sessionStorage.getItem(key)), storageKey), held);
  assert.equal(await page.evaluate(key => JSON.parse(sessionStorage.getItem(key)).delivery, submissionKey), "queued");
  const recovery = page.getByRole("button", { name: "Request new progress access for v0.1.6", exact: true });
  await recovery.click();
  await page.waitForFunction(({ key, first }) => JSON.parse(sessionStorage.getItem(key))?.request.jobId !== first,
    { key: submissionKey, first: watched.request.jobId });
  const replacement = await page.evaluate(key => JSON.parse(sessionStorage.getItem(key)), submissionKey);
  assert.equal(replacement.request.targetJobId, target.id);
  assert.deepEqual(await page.evaluate(key => JSON.parse(sessionStorage.getItem(key)), storageKey), held);
  await f.setGrant(target.id, replacement.capability.token);
  await page.waitForFunction(({ key, token }) => JSON.parse(sessionStorage.getItem(key))?.token === token,
    { key: storageKey, token: replacement.capability.token });
});

test("a recorded terminal update with no grant proof leaves future exact-version approval available", {
  skip: !browserPath && "A local Chromium browser is required", timeout: 30_000,
}, async t => {
  const f = await fixture(t);
  const held = { jobId: randomUUID(), token: randomBytes(32).toString("base64url"), requestedAt: f.now, observed: true };
  const page = await f.browser.newPage();
  await page.addInitScript(({ key, held }) => sessionStorage.setItem(key, JSON.stringify(held)), { key: storageKey, held });
  await page.goto(f.base + "/admin");
  await page.getByRole("button", { name: "Updates", exact: true }).click();
  await page.getByRole("button", { name: "Update now", exact: true }).click();
  await page.getByRole("button", { name: "Install v0.1.6", exact: true }).click();
  await visible(page.getByText(/waiting for the updater/i));
  const approved = f.posts[0].body;
  const release = { version: "0.1.7", notes: "New signed target.", publishedAt: iso(f.now), deadline: iso(f.now + 7 * 86_400_000) };
  await f.setSnapshot({ availableRelease: release, latestRelease: { ...release, compatibility: "compatible" },
    history: [{ id: approved.jobId, targetVersion: approved.targetVersion, trigger: "administrator", phase: "failed",
      createdAt: iso(f.now), updatedAt: iso(f.now) }] });
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await visible(page.getByText("The update ended. Progress access is still unconfirmed."));
  assert.deepEqual(await page.evaluate(key => JSON.parse(sessionStorage.getItem(key)), storageKey), held);
  await page.getByRole("button", { name: "Update now", exact: true }).click();
  await visible(page.getByRole("dialog", { name: "Install v0.1.7?" }));
  assert.equal(f.posts.length, 1);
});

for (const oldQueued of [false, true]) {
  test(`replacing an unconfirmed install after loss ${oldQueued ? "after" : "before"} enqueue requires exact approval`, {
    skip: !browserPath && "A local Chromium browser is required", timeout: 35_000,
  }, async t => {
    const f = await fixture(t, { persistQueue: true });
    const held = { jobId: randomUUID(), token: randomBytes(32).toString("base64url"), requestedAt: f.now, observed: true };
    const page = await f.browser.newPage();
    await page.goto(f.base + "/admin");
    await page.evaluate(({ key, held }) => sessionStorage.setItem(key, JSON.stringify(held)), { key: storageKey, held });
    const stored = key => page.evaluate(key => JSON.parse(sessionStorage.getItem(key)), key);
    const updates = page.getByRole("button", { name: "Updates", exact: true });
    const update = page.getByRole("button", { name: "Update now", exact: true });
    const retry = page.getByRole("button", { name: "Retry v0.1.6 approval", exact: true });
    await updates.click();
    if (oldQueued) {
      f.dropNextResponse();
    } else {
      await page.route("**/api/admin/updates", route =>
        route.request().method() === "POST" ? route.abort("failed") : route.continue());
    }
    await update.click();
    await page.getByRole("button", { name: "Install v0.1.6", exact: true }).click();
    await visible(page.getByText(/request result is unknown/i));
    const old = await stored(submissionKey);
    if (!oldQueued) await page.unroute("**/api/admin/updates");
    assert.equal(old.request.targetVersion, "0.1.6");
    assert.deepEqual(await f.queued(), oldQueued ? [old.request.jobId + ".json"] : []);

    const release = { version: "0.1.7", notes: "New signed target.", publishedAt: iso(f.now), deadline: iso(f.now + 7 * 86_400_000) };
    await f.setSnapshot({ availableRelease: release, latestRelease: { ...release, compatibility: "compatible" } });
    if (!oldQueued) {
      f.setConflict({ code: "request-rejected", error: "Check for updates and confirm the currently available version." });
      await retry.click();
      await visible(page.getByRole("alert").getByText(/confirm the currently available version/i));
      assert.deepEqual(f.posts[0].body, old.request);
      assert.equal(f.posts[0].headers.authorization, "Bearer " + old.capability.token);
      assert.deepEqual(await f.queued(), []);
      f.setConflict(null);
    }
    await page.reload();
    await updates.click();
    await visible(retry);
    await visible(page.getByText("Compatible release v0.1.7", { exact: true }));
    await visible(page.getByText("Progress access expired or was revoked."));
    assert.deepEqual(await stored(submissionKey), old);
    assert.equal(await update.isEnabled(), true, "The newly eligible release can be confirmed");
    await update.click();
    const dialog = page.getByRole("dialog", { name: "Install v0.1.7?" });
    await visible(dialog.getByText(/v0\.1\.6.*may still run/i));
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    assert.deepEqual(await stored(submissionKey), old);
    assert.deepEqual(await stored(storageKey), held);
    assert.equal(f.posts.length, 1);

    const confirm = dialog.getByRole("button", { name: /v0\.1\.7/ });
    if (!oldQueued) {
      await page.evaluate(key => {
        const setItem = Storage.prototype.setItem;
        Storage.prototype.setItem = function (name, value) {
          if (name === key) {
            Storage.prototype.setItem = setItem;
            throw new DOMException("Storage full", "QuotaExceededError");
          }
          return setItem.call(this, name, value);
        };
      }, submissionKey);
      await update.click();
      await confirm.click();
      await visible(page.getByRole("alert").getByText(/allow session storage/i));
      assert.deepEqual(await stored(submissionKey), old);
      assert.equal(f.posts.length, 1);
    }
    await update.click();
    if (oldQueued) {
      // The worker starts the first job between confirmation and API validation.
      await f.setSnapshot({ activeJob: { id: old.request.jobId, targetVersion: "0.1.6", trigger: "administrator",
        phase: "pull", createdAt: iso(f.now), updatedAt: iso(f.now) } });
      f.setConflict({ code: "request-rejected", error: "An update is already in progress." });
    }
    await confirm.click();
    if (oldQueued) {
      await visible(page.getByRole("alert").getByText(/already in progress/i));
      assert.deepEqual(await stored(submissionKey), old);
      assert.deepEqual(await f.queued(), [old.request.jobId + ".json"]);
      await visible(page.getByText("Downloading verified release", { exact: true }));
      assert.equal(await update.isEnabled(), false);
    } else {
      await visible(page.getByText(/request queued/i));
      const replacement = await stored(submissionKey);
      assert.deepEqual(replacement.request, f.posts[1].body);
      assert.equal(replacement.capability.token, f.posts[1].headers.authorization.slice(7));
      assert.equal(replacement.delivery, "queued");
      assert.deepEqual(await f.queued(), [replacement.request.jobId + ".json"]);
    }
    assert.equal(f.posts.length, 2);
    assert.deepEqual(f.posts[1].body, { command: "install", jobId: f.posts[1].body.jobId, targetVersion: "0.1.7" });
    assert.notEqual(f.posts[1].body.jobId, old.request.jobId);
    assert.notEqual(f.posts[1].headers.authorization, "Bearer " + old.capability.token);
    assert.deepEqual(await stored(storageKey), held);
  });
}
