import assert from "node:assert/strict";
import { test } from "node:test";
import { driveHarness, deferred } from "./helpers/search-drive.mjs";

const page = (name, nextCursor) => ({ quota: { allocated_bytes: "1000", used_bytes: "0" }, folders: [], files: [{ id: name, name, size: 0 }], pagination: { hasMore: Boolean(nextCursor), nextCursor } });

test("Recent opens with the newest files first instead of alphabetical order", async () => {
  const drive = driveHarness(url => url.startsWith("/api/library?") ? {
    quota: { allocated_bytes: "1000", used_bytes: "10" }, folders: [],
    files: [
      { id: "old", name: "Alpine.pdf", size: 10, updatedAt: "2026-12-01T10:00:00Z" },
      { id: "new", name: "Weekend.jpg", size: 10, updatedAt: "2026-12-06T10:00:00Z" },
    ],
  } : undefined);
  await drive.mount();
  await drive.click("Recent");
  assert.deepEqual(drive.rows(), ["Weekend.jpg", "Alpine.pdf"]);
});
function pages(url) {
  const params = new URL(url, "http://localhost").searchParams;
  if (!url.startsWith("/api/library?") || !params.get("q")) return;
  return params.get("cursor") ? page("last-match.txt", null) : page("first-match.txt", "second-page");
}

test("search exposes more results and Next/Previous navigate without losing the query", async () => {
  const drive = driveHarness(pages);
  await drive.mount(); await drive.search("match");
  assert.match(drive.content(), /More results available/);
  assert.equal(drive.controls().find(control => control.name === "Previous page")?.disabled, true);
  await drive.click("Next page");
  assert.deepEqual(drive.rows(), ["last-match.txt"]);
  assert.equal(drive.controls().find(control => control.name === "Next page")?.disabled, true);
  await drive.click("Previous page");
  assert.deepEqual(drive.rows(), ["first-match.txt"]);
});

test("changing search resets its cursor and ignores a pending old page response", async () => {
  const pending = deferred();
  const drive = driveHarness(url => url.includes("cursor=") ? pending.promise : pages(url));
  await drive.mount(); await drive.search("match");
  drive.startClick("Next page"); await drive.flush();
  await drive.search("new");
  assert.deepEqual(drive.rows(), ["first-match.txt"]);
  pending.resolve(page("stale-match.txt", null)); await drive.flush();
  assert.deepEqual(drive.rows(), ["first-match.txt"]);
  assert.equal(drive.controls().find(control => control.name === "Previous page")?.disabled, true);
});

test("failed later pages allow returning to earlier results and paging does not appear in Recent or Trash", async () => {
  const drive = driveHarness(url => url.includes("cursor=") ? Promise.reject(new Error("Search unavailable")) : pages(url));
  await drive.mount(); await drive.search("match"); await drive.click("Next page");
  assert.match(drive.error(), /Search unavailable/);
  await drive.click("Previous page"); assert.deepEqual(drive.rows(), ["first-match.txt"]);
  await drive.click("Recent"); assert.equal(drive.controls().some(control => control.name === "Next page"), false);
  await drive.click("Trash"); await drive.search("match"); assert.equal(drive.controls().some(control => control.name === "Next page"), false);
});
