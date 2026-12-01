import { createPublicKey, verify } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

const MAX_CATALOG_BYTES = 1024 * 1024;
const MAX_RELEASES = 256;
const MAX_FUTURE_MS = 5 * 60_000;
const STABLE_VERSION = /^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/;
const UTC_TIMESTAMP = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,3}))?Z$/;
const RELEASE_IMAGE = /^ghcr\.io\/jnanasagara\/enderchest@sha256:[0-9a-f]{64}$/;
const LINUX_PLATFORM = /^linux\/[a-z0-9]+(?:\/[a-z0-9]+)?$/;
const MIGRATION_NAME = /^[0-9]{3,}_[a-z0-9_]+\.sql$/;
const SHA256 = /^[0-9a-f]{64}$/;
const PUBLIC_KEY_PEM = /^-----BEGIN PUBLIC KEY-----\r?\n([A-Za-z0-9+/=\r\n]+)\r?\n-----END PUBLIC KEY-----$/;
const RELEASE_FIELDS = [
  "version", "publishedAt", "image", "platforms", "minUpdaterVersion",
  "upgradeFrom", "migrations", "objectFormat", "notes",
];

/**
 * @typedef {object} Release
 * @property {string} version
 * @property {string} publishedAt
 * @property {string} image
 * @property {string[]} platforms
 * @property {string} minUpdaterVersion
 * @property {{min: string, maxExclusive: string}} upgradeFrom
 * @property {{name: string, sha256: string}[]} migrations
 * @property {"garage-v1"} objectFormat
 * @property {string} notes
 */

/** @typedef {Date | number | string} Clock */

function matches(pattern, value) {
  return typeof value === "string" && pattern.test(value);
}

function isRecord(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === null || prototype === Object.prototype;
}

function isJsonProperty(property) {
  return property?.enumerable === true && Object.hasOwn(property, "value");
}

function hasExactFields(value, fields) {
  return isRecord(value) && Reflect.ownKeys(value).length === fields.length
    && fields.every((field) => isJsonProperty(Object.getOwnPropertyDescriptor(value, field)));
}

/** @param {string} a @param {string} b */
export function compareVersions(a, b) {
  if (!matches(STABLE_VERSION, a) || !matches(STABLE_VERSION, b)) {
    throw new TypeError("Expected strict stable versions");
  }
  const left = a.split(".");
  const right = b.split(".");
  for (let index = 0; index < left.length; index++) {
    if (left[index].length !== right[index].length) {
      return Math.sign(left[index].length - right[index].length);
    }
    if (left[index] !== right[index]) {
      return left[index] < right[index] ? -1 : 1;
    }
  }
  return 0;
}

/** @param {string} value */
export function parseUtcTimestamp(value) {
  const match = typeof value === "string" && UTC_TIMESTAMP.exec(value);
  if (!match) throw new TypeError("Expected an ISO UTC timestamp");

  // Round-trip to catch impossible dates that JavaScript's date parser normalizes.
  const normalized = `${match[1]}.${(match[2] ?? "").padEnd(3, "0")}Z`;
  const time = Date.parse(normalized);
  if (!Number.isFinite(time) || new Date(time).toISOString() !== normalized) {
    throw new TypeError("Invalid ISO UTC timestamp");
  }
  return time;
}

/** @param {Clock} now */
export function clockMilliseconds(now) {
  if (typeof now === "string") return parseUtcTimestamp(now);
  const milliseconds = now instanceof Date ? now.getTime() : now;
  if (!Number.isInteger(milliseconds) || !Number.isFinite(new Date(milliseconds).getTime())) {
    throw new TypeError("Invalid clock time");
  }
  return milliseconds;
}

function validateRelease(release) {
  if (!hasExactFields(release, RELEASE_FIELDS)
    || !matches(STABLE_VERSION, release.version)
    || !matches(STABLE_VERSION, release.minUpdaterVersion)
    || !matches(RELEASE_IMAGE, release.image)
    || release.objectFormat !== "garage-v1"
    || typeof release.notes !== "string") {
    throw new Error("Invalid release metadata");
  }
  const { upgradeFrom, platforms, migrations } = release;
  if (!hasExactFields(upgradeFrom, ["min", "maxExclusive"])
    || compareVersions(upgradeFrom.min, upgradeFrom.maxExclusive) >= 0) {
    throw new Error("Invalid release upgrade range");
  }
  if (!Array.isArray(platforms) || platforms.length === 0
    || new Set(platforms).size !== platforms.length) {
    throw new Error("Invalid release platforms");
  }
  for (const platform of platforms) {
    if (!matches(LINUX_PLATFORM, platform)) throw new Error("Invalid release platforms");
  }
  if (!Array.isArray(migrations)) throw new Error("Invalid release migrations");
  const migrationNames = new Set();
  for (const migration of migrations) {
    if (!hasExactFields(migration, ["name", "sha256"])
      || !matches(MIGRATION_NAME, migration.name)
      || !matches(SHA256, migration.sha256)
      || migrationNames.has(migration.name)) {
      throw new Error("Invalid release migrations");
    }
    migrationNames.add(migration.name);
  }
  return parseUtcTimestamp(release.publishedAt);
}

function validateObservedReleases(observedReleases) {
  if (!isRecord(observedReleases)) throw new TypeError("Invalid observed release dictionary");
  for (const version of Reflect.ownKeys(observedReleases)) {
    const property = Object.getOwnPropertyDescriptor(observedReleases, version);
    if (!matches(STABLE_VERSION, version) || !isJsonProperty(property) || property.value?.version !== version) {
      throw new TypeError("Invalid observed release entry");
    }
    validateRelease(property.value);
  }
}

export function parseReleasePublicKey(pem) {
  const match = typeof pem === "string" && PUBLIC_KEY_PEM.exec(pem.trim());
  if (!match) throw new Error("Expected one Ed25519 SPKI public key PEM");

  const base64 = match[1].replace(/[\r\n]/g, "");
  const der = Buffer.from(base64, "base64");
  if (der.toString("base64") !== base64) throw new Error("Invalid release signing key encoding");

  let key;
  try {
    key = createPublicKey({ key: der, format: "der", type: "spki" });
  } catch {
    throw new Error("Invalid release signing key");
  }
  if (key.asymmetricKeyType !== "ed25519" || !key.export({ format: "der", type: "spki" }).equals(der)) {
    throw new Error("Expected one Ed25519 SPKI public key PEM");
  }
  return key;
}

function verifySignature(bytes, envelope, trustedKeys) {
  if (!hasExactFields(envelope, ["keyId", "signature"])
    || typeof envelope.keyId !== "string" || envelope.keyId.length === 0
    || typeof envelope.signature !== "string" || envelope.signature.length !== 88) {
    throw new Error("Invalid release signature envelope");
  }
  if (!isRecord(trustedKeys) || !Object.hasOwn(trustedKeys, envelope.keyId)) {
    throw new Error("Unknown release signing key");
  }
  const signature = Buffer.from(envelope.signature, "base64");
  if (signature.length !== 64 || signature.toString("base64") !== envelope.signature) {
    throw new Error("Invalid Ed25519 release signature encoding");
  }
  const key = parseReleasePublicKey(trustedKeys[envelope.keyId]);
  if (!verify(null, bytes, key, signature)) {
    throw new Error("Release catalog signature verification failed");
  }
}

/**
 * The controller can persist observedReleases as a JSON object keyed by version.
 * Each value is the complete validated release. Verification validates the history,
 * compares repeated records by value, and leaves persistence to the caller.
 *
 * @param {Uint8Array | ArrayBuffer} payloadBytes
 * @param {unknown} signatureEnvelope Parsed detached signature JSON.
 * @param {Record<string, string>} trustedKeys Ed25519 SPKI public key PEMs by key ID.
 * @param {{now: Clock, observedReleases?: Record<string, Release>}} options
 * @returns {{format: 1, channel: "stable", releases: Release[]}}
 */
export function verifyCatalog(payloadBytes, signatureEnvelope, trustedKeys, { now, observedReleases = {} }) {
  if (!(payloadBytes instanceof Uint8Array || payloadBytes instanceof ArrayBuffer)
    || payloadBytes.byteLength > MAX_CATALOG_BYTES) {
    throw new Error("Release catalog must be bytes no larger than one MiB");
  }
  validateObservedReleases(observedReleases);
  const checkedAt = clockMilliseconds(now);
  // Verify and parse the same snapshot, including for views backed by shared memory.
  const view = payloadBytes instanceof ArrayBuffer ? new Uint8Array(payloadBytes) : payloadBytes;
  const bytes = new Uint8Array(view);
  verifySignature(bytes, signatureEnvelope, trustedKeys);

  return parseCatalog(bytes, { now: checkedAt, observedReleases });
}

/** Validate unsigned local build input; downloaded feeds must use verifyCatalog. */
export function parseCatalog(bytes, { now, observedReleases = {} }) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength > MAX_CATALOG_BYTES) throw new Error("Release catalog exceeds byte limit");
  validateObservedReleases(observedReleases);
  const checkedAt = clockMilliseconds(now);
  let catalog;
  try {
    catalog = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes));
  } catch {
    throw new Error("Release catalog must contain UTF-8 JSON");
  }
  if (!hasExactFields(catalog, ["format", "channel", "releases"])
    || catalog.format !== 1 || catalog.channel !== "stable"
    || !Array.isArray(catalog.releases) || catalog.releases.length > MAX_RELEASES) {
    throw new Error("Invalid stable release catalog schema or release count");
  }
  const versions = new Set();
  for (const release of catalog.releases) {
    if (validateRelease(release) > checkedAt + MAX_FUTURE_MS) {
      throw new Error("Release publication is more than five minutes in the future");
    }
    if (versions.has(release.version)) throw new Error("Duplicate release version");
    if (Object.hasOwn(observedReleases, release.version)
      && !isDeepStrictEqual(release, observedReleases[release.version])) {
      throw new Error("Previously observed release data changed");
    }
    versions.add(release.version);
  }
  return catalog;
}
