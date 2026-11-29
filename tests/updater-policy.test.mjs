import assert from "node:assert/strict";
import { test } from "node:test";
import { DAY_MS, GRACE_MS, RETRY_MS, WARNING_MS, selectUpdate, updateDeadline } from "../updater/policy.mjs";

function release(version, publishedAt, overrides = {}) {
  return {
    version,
    publishedAt,
    image: `ghcr.io/jnanasagara/enderchest@sha256:${"a".repeat(64)}`,
    platforms: ["linux/amd64"],
    minUpdaterVersion: "1.0.0",
    upgradeFrom: { min: "0.1.5", maxExclusive: version },
    migrations: [],
    objectFormat: "garage-v1",
    notes: "",
    ...overrides,
  };
}

const context = { currentVersion: "0.1.5", updaterVersion: "1.0.0", platform: "linux/amd64" };
const older = release("0.1.6", "2026-11-22T09:30:00.000Z");
const newer = release("0.1.10", "2026-11-24T06:00:00.000Z");

test("exports the shared timing intervals in milliseconds", () => {
  assert.equal(DAY_MS, 86_400_000);
  assert.equal(GRACE_MS, 604_800_000);
  assert.equal(WARNING_MS, 300_000);
  assert.equal(RETRY_MS, 3_600_000);
});

test("automatic installation becomes eligible exactly seven elapsed days after publication", () => {
  const options = { ...context, automatic: true };
  assert.equal(selectUpdate([older], { ...options, now: new Date("2026-11-29T09:29:59.999Z") }), null);
  assert.equal(selectUpdate([older], { ...options, now: new Date("2026-11-29T09:30:00.000Z") }), older);
});

test("manual selection can approve the most recent release before its automatic deadline", () => {
  const now = new Date("2026-11-25T12:00:00.000Z");
  assert.equal(selectUpdate([newer, older], { ...context, now, automatic: false }), newer);
  assert.equal(selectUpdate([newer, older], { ...context, now, automatic: true }), null);
});

test("an authenticated release within accepted clock skew can be approved early", () => {
  const now = new Date("2026-11-22T09:29:59.000Z");
  assert.equal(selectUpdate([older], { ...context, now, automatic: false }), older);
});

test("a fresh superseding release keeps the prior automatic update due", () => {
  const now = new Date("2026-11-29T18:00:00.000Z");
  assert.equal(selectUpdate([older, newer], { ...context, now, automatic: true }), older);
  assert.equal(selectUpdate([older, newer], { ...context, now, automatic: false }), newer);
  assert.equal(updateDeadline(older), "2026-11-29T09:30:00.000Z");
});

test("offline catchup selects the highest mature version regardless of input order", () => {
  const now = new Date("2026-12-06T12:00:00.000Z");
  const fresh = release("0.1.11", "2026-12-06T08:00:00.000Z");
  const options = { ...context, now, automatic: true };
  assert.equal(selectUpdate([fresh, older, newer], options), newer);
  assert.equal(selectUpdate([newer, fresh, older], options), newer);
});

test("serialized releases keep their deadlines across an offline restart", () => {
  const initial = release("0.2.0", "2026-10-31T23:30:00.250Z");
  const restored = JSON.parse(JSON.stringify(initial));
  assert.equal(updateDeadline(initial), "2026-11-07T23:30:00.250Z");
  assert.equal(updateDeadline(restored), "2026-11-07T23:30:00.250Z");
  const now = Date.parse("2026-11-18T00:00:00Z");
  assert.equal(selectUpdate([restored], { ...context, now, automatic: true }), restored);
});

test("filters by the minimum updater version, exact Linux platform and installed-version range", () => {
  const now = new Date("2026-12-06T12:00:00.000Z");
  const options = { ...context, now, automatic: true };
  const incompatible = [
    release("0.1.7", older.publishedAt, { minUpdaterVersion: "1.0.1" }),
    release("0.1.8", older.publishedAt, { platforms: ["linux/arm64"] }),
    release("0.1.9", older.publishedAt, { platforms: ["linux/amd64/v3"] }),
    release("0.1.10", older.publishedAt, { upgradeFrom: { min: "0.1.6", maxExclusive: "0.1.11" } }),
    release("0.1.11", older.publishedAt, { upgradeFrom: { min: "0.1.4", maxExclusive: "0.1.5" } }),
  ];
  assert.equal(selectUpdate(incompatible, options), null);
  assert.equal(selectUpdate([...incompatible, older], options), older);
  assert.equal(selectUpdate([...incompatible, older], { ...options, automatic: false }), older);
});

test("never selects the installed version or a downgrade", () => {
  const now = new Date("2026-12-06T12:00:00.000Z");
  const contextWithNewerInstall = { ...context, currentVersion: "0.1.6" };
  const upgradeFrom = { min: "0.1.5", maxExclusive: "1.0.0" };
  const same = { ...older, upgradeFrom };
  const downgrade = release("0.1.5", older.publishedAt, { upgradeFrom });
  assert.equal(selectUpdate([same, downgrade], { ...contextWithNewerInstall, now, automatic: true }), null);
});

test("rejects an invalid clock and invalid publication instants", () => {
  assert.throws(() => selectUpdate([older], { ...context, now: new Date("invalid"), automatic: true }));
  assert.throws(() => updateDeadline({ ...older, publishedAt: "2026-02-30T00:00:00Z" }));
});

test("requires an explicit automatic or manual mode before selecting a fresh release", () => {
  const now = new Date("2026-11-23T09:30:00Z");
  assert.throws(() => selectUpdate([older], { ...context, now }));
});
