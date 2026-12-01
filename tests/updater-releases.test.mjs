import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { test } from "node:test";
import { compareVersions, parseReleasePublicKey, verifyCatalog } from "../updater/releases.mjs";

const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const trustedKeys = { release: publicKey.export({ type: "spki", format: "pem" }) };
const now = new Date("2026-11-29T12:00:00Z");
const image = `ghcr.io/jnanasagara/enderchest@sha256:${"a".repeat(64)}`;

function release(overrides = {}) {
  return {
    version: "0.1.6",
    publishedAt: "2026-11-29T11:00:00Z",
    image,
    platforms: ["linux/amd64", "linux/arm64"],
    minUpdaterVersion: "1.0.0",
    upgradeFrom: { min: "0.1.5", maxExclusive: "0.1.6" },
    migrations: [{ name: "001_initial_schema.sql", sha256: "b".repeat(64) }],
    objectFormat: "garage-v1",
    notes: "Stability updates.\n",
    ...overrides,
  };
}

function catalog(releases = [release()]) {
  return { format: 1, channel: "stable", releases };
}

function envelope(payload, keyId = "release") {
  return { keyId, signature: sign(null, payload, privateKey).toString("base64") };
}

function verify(payloadObject, options = {}) {
  const payload = Buffer.from(JSON.stringify(payloadObject));
  return verifyCatalog(payload, envelope(payload), trustedKeys, { now, ...options });
}

test("accepts a trusted Ed25519 signature over exact catalog bytes", () => {
  const records = catalog();
  const payload = Buffer.from(` ${JSON.stringify(records, null, 2)}\n`);
  assert.deepEqual(verifyCatalog(payload, envelope(payload), trustedKeys, { now }), records);
});

test("rejects modified payload bytes even when the parsed catalog would be identical", () => {
  const payload = Buffer.from(JSON.stringify(catalog()));
  const changed = Buffer.concat([payload, Buffer.from("\n")]);
  assert.throws(() => verifyCatalog(changed, envelope(payload), trustedKeys, { now }));
});

test("rejects changed signatures, unknown keys and permissive base64 encodings", () => {
  const payload = Buffer.from(JSON.stringify(catalog()));
  const valid = envelope(payload);
  const changed = Buffer.from(valid.signature, "base64");
  changed[0] ^= 1;
  for (const signatureEnvelope of [
    { ...valid, signature: changed.toString("base64") },
    envelope(payload, "unknown"),
    { ...valid, signature: valid.signature.replace(/=/g, "") },
    { ...valid, signature: `${valid.signature}\n` },
    { ...valid, algorithm: "ed25519" },
  ]) {
    assert.throws(() => verifyCatalog(payload, signatureEnvelope, trustedKeys, { now }));
  }
  const inheritedKeys = Object.create(trustedKeys);
  assert.throws(() => verifyCatalog(payload, valid, inheritedKeys, { now }));
});

test("rejects an Ed25519 signature from a different generated key", () => {
  const payload = Buffer.from(JSON.stringify(catalog()));
  const otherKey = generateKeyPairSync("ed25519").publicKey;
  const otherTrustedKeys = { release: otherKey.export({ type: "spki", format: "pem" }) };
  assert.throws(() => verifyCatalog(payload, envelope(payload), otherTrustedKeys, { now }));
});

test("rejects a PKCS#8 private signing key in the public trust configuration", () => {
  const payload = Buffer.from(JSON.stringify(catalog()));
  const privatePem = privateKey.export({ type: "pkcs8", format: "pem" });
  assert.throws(() => verifyCatalog(payload, envelope(payload), { release: privatePem }, { now }));
});

test("rejects a PEM bundle that includes a private signing key", () => {
  const payload = Buffer.from(JSON.stringify(catalog()));
  const privatePem = privateKey.export({ type: "pkcs8", format: "pem" });
  const bundle = { release: trustedKeys.release + privatePem };
  assert.throws(() => verifyCatalog(payload, envelope(payload), bundle, { now }));
});

test("rejects signed malformed UTF-8", () => {
  const bytesBeforeNotes = Buffer.from(JSON.stringify(catalog()).replace(/Stability updates.*$/, ""));
  const payload = Buffer.concat([bytesBeforeNotes, Buffer.from([0xff]), Buffer.from('"}]}')]);
  assert.throws(() => verifyCatalog(payload, envelope(payload), trustedKeys, { now }));
});

test("allows only the approved repository and a lowercase SHA-256 digest", () => {
  for (const badImage of [
    image.replace("ghcr.io", "docker.io"),
    image.replace("/enderchest@", "/other@"),
    "ghcr.io/jnanasagara/enderchest:0.1.6",
    image.replace("@", ":latest@"),
    image.replace("a".repeat(64), "A".repeat(64)),
    `${image}/anything`,
  ]) {
    assert.throws(() => verify(catalog([release({ image: badImage })])), badImage);
  }
});

test("rejects duplicate release versions", () => {
  assert.throws(() => verify(catalog([release(), release()])));
});

test("accepts previously observed data in a different JSON field order", () => {
  const previous = release();
  const reordered = {
    ...Object.fromEntries(Object.entries(previous).reverse()),
    upgradeFrom: { maxExclusive: "0.1.6", min: "0.1.5" },
  };
  const observedReleases = JSON.parse(JSON.stringify({ [previous.version]: previous }));
  assert.deepEqual(verify(catalog([reordered]), { observedReleases }), catalog([previous]));
});

test("accepts an observed version dictionary with a null prototype", () => {
  const previous = release();
  const observedReleases = Object.assign(Object.create(null), { [previous.version]: previous });
  assert.deepEqual(verify(catalog([previous]), { observedReleases }), catalog([previous]));
});

test("rejects a Map of observed versions when a new publication date is signed", () => {
  const previous = release({ publishedAt: "2026-11-15T11:00:00Z" });
  const observedReleases = new Map([[previous.version, previous]]);
  assert.throws(() => verify(catalog(), { observedReleases }));
});

test("rejects a JSON catalog wrapper as an observed version dictionary", () => {
  const previous = release({ publishedAt: "2026-11-15T11:00:00Z" });
  const observedReleases = JSON.parse(JSON.stringify({ releases: [previous] }));
  assert.throws(() => verify(catalog(), { observedReleases }));
});

test("rejects observed version keys that do not match their release records", () => {
  const previous = release({ publishedAt: "2026-11-15T11:00:00Z" });
  assert.throws(() => verify(catalog(), { observedReleases: { "0.1.4": previous } }));
});

test("rejects an inherited observation dictionary", () => {
  const previous = release({ publishedAt: "2026-11-15T11:00:00Z" });
  const observedReleases = Object.create({ [previous.version]: previous });
  assert.throws(() => verify(catalog(), { observedReleases }));
});

test("validates the complete observations for versions omitted from a new catalog", () => {
  const previous = release({ version: "0.1.4", image: "invalid" });
  assert.throws(() => verify(catalog(), { observedReleases: { [previous.version]: previous } }));
});

test("rejects changes to previously observed release data after reload", () => {
  const previous = release();
  const observedReleases = JSON.parse(JSON.stringify({ [previous.version]: previous }));
  for (const overrides of [
    { publishedAt: "2026-11-28T11:00:00Z" },
    { notes: "new notes" },
    { migrations: [{ name: "001_initial_schema.sql", sha256: "c".repeat(64) }] },
  ]) {
    assert.throws(() => verify(catalog([release(overrides)]), { observedReleases }));
  }
  assert.deepEqual(observedReleases, { [previous.version]: previous });
});

test("accepts publication timestamps at the inclusive five-minute future limit", () => {
  const publishedAt = "2026-11-29T12:05:00.000Z";
  const records = catalog([release({ publishedAt })]);
  assert.deepEqual(verify(records), records);
  const fractional = catalog([release({ publishedAt: "2026-11-29T12:04:59.9Z" })]);
  assert.deepEqual(verify(fractional), fractional);
});

test("rejects dates after the five-minute limit and malformed UTC instants", () => {
  for (const publishedAt of [
    "2026-11-29T12:05:00.001Z",
    "2026-02-30T00:00:00Z",
    "2026-11-28T24:00:00Z",
    "2026-11-29T12:00:00+00:00",
    "2026-11-29",
    "2026-11-29T00:00:00Z\n",
  ]) {
    assert.throws(() => verify(catalog([release({ publishedAt })])), publishedAt);
  }
});

test("requires the exact schema and the supported storage format", () => {
  for (const invalid of [
    { ...catalog(), format: "1" },
    { ...catalog(), channel: "preview" },
    { ...catalog(), extra: true },
    catalog([release({ extra: true })]),
    catalog([release({ notes: {} })]),
    catalog([release({ objectFormat: "unknown" })]),
    catalog([release({ version: "0.1.6-rc.1" })]),
    catalog([release({ minUpdaterVersion: "01.0.0" })]),
    catalog([release({ upgradeFrom: { min: "0.1.6", maxExclusive: "0.1.6" } })]),
    catalog([release({ upgradeFrom: { min: "0.1.5", maxExclusive: "0.1.6", extra: true } })]),
    catalog([release({ platforms: [] })]),
    catalog([release({ platforms: ["windows/amd64"] })]),
    catalog([release({ platforms: ["linux/amd64/../arm64"] })]),
    catalog([release({ platforms: ["linux/amd64", "linux/amd64"] })]),
    catalog([release({ migrations: [{ name: "../001_initial_schema.sql", sha256: "b".repeat(64) }] })]),
    catalog([release({ migrations: [{ name: "001_initial_schema.sql", sha256: "B".repeat(64) }] })]),
    catalog([release({ migrations: [...release().migrations, ...release().migrations] })]),
  ]) {
    assert.throws(() => verify(invalid), JSON.stringify(invalid));
  }
});

test("caps signed catalog size at one MiB and release count at 256", () => {
  const payload = Buffer.from(JSON.stringify(catalog()));
  const maxSize = 1024 * 1024;
  const atLimit = Buffer.concat([payload, Buffer.alloc(maxSize - payload.length, " ")]);
  assert.deepEqual(verifyCatalog(atLimit, envelope(atLimit), trustedKeys, { now }), catalog());
  const tooLarge = Buffer.concat([atLimit, Buffer.from(" ")]);
  assert.throws(() => verifyCatalog(tooLarge, envelope(tooLarge), trustedKeys, { now }));
  const releases = Array.from({ length: 257 }, (_, index) => release({ version: `0.2.${index}` }));
  assert.equal(verify(catalog(releases.slice(0, 256))).releases.length, 256);
  assert.throws(() => verify(catalog(releases)));
});

test("compares stable versions numerically without losing precision", () => {
  assert.ok(compareVersions("1.10.0", "1.9.99") > 0);
  assert.ok(compareVersions("1.0.0", "2.0.0") < 0);
  assert.ok(compareVersions("1.0.9007199254740992", "1.0.9007199254740993") < 0);
  assert.equal(compareVersions("0.1.5", "0.1.5"), 0);
  for (const invalid of ["v1.0.0", "1.0", "1.0.0+meta", "1.0.0\n", "01.0.0", 1]) {
    assert.throws(() => compareVersions(invalid, "1.0.0"));
  }
});

test("the config key parser accepts a single public Ed25519 PEM and rejects private material", () => {
  assert.equal(parseReleasePublicKey(trustedKeys.release).asymmetricKeyType, "ed25519");
  const secret = privateKey.export({ format: "pem", type: "pkcs8" });
  assert.throws(() => parseReleasePublicKey(trustedKeys.release + secret));
});
