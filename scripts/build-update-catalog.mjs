import { readFile, mkdir, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { compareVersions, parseCatalog, verifyCatalog } from "../updater/releases.mjs";
import { validateBootstrapRelease } from "./bootstrap-policy.mjs";
import { migrationInventory } from "./apply-migrations.mjs";

/** Append only to authenticated complete history. No network or signing secrets. */
export async function buildUpdateCatalog({ input, priorPayload, priorSignature, trustedKeys, now = Date.now() }) {
  if (!priorPayload || !priorSignature || !trustedKeys) throw new Error("Verified prior history and trusted keys are required, including signed empty genesis history");
  const prior = verifyCatalog(priorPayload, priorSignature, trustedKeys, { now });
  const actualVersion = JSON.parse(await readFile(new URL("../package.json", import.meta.url))).version;
  if (!input || input.version !== actualVersion) throw new Error("Release version must match package version");
  if (prior.releases.some(r => compareVersions(r.version, input.version) >= 0)) throw new Error("Release version is immutable and must increase");
  if (!input.upgradeFrom || input.upgradeFrom.maxExclusive !== input.version
    || compareVersions(input.upgradeFrom.min, input.version) >= 0
    || !(prior.releases.length ? prior.releases.some(r => r.version === input.upgradeFrom.min) : input.upgradeFrom.min === "0.1.5")) {
    throw new Error("Explicit supported upgrade path from retained history is required");
  }
  const inventory = await migrationInventory();
  if (!isDeepStrictEqual(input.migrations, inventory)) throw new Error("Complete ordered image migration inventory must match source SQL");
  for (const previous of prior.releases) {
    if (compareVersions(previous.version, input.upgradeFrom.min) >= 0
      && !isDeepStrictEqual(previous.migrations, inventory.slice(0, previous.migrations.length))) {
      throw new Error("Supported upgrade path changes previously signed SQL inventory");
    }
  }
  if (!isDeepStrictEqual(input.trustedKeys, trustedKeys)) throw new Error("Bootstrap trust must match reviewed public keys");
  const bootstrap = validateBootstrapRelease({ format: 1, version: input.version, app: input.app,
    worker: input.worker, gateway: input.gateway, source: input.source, trustedKeys, migrations: inventory });
  const release = { version: input.version, publishedAt: input.publishedAt, image: input.app,
    platforms: ["linux/amd64"], minUpdaterVersion: input.minUpdaterVersion,
    upgradeFrom: input.upgradeFrom, migrations: inventory, objectFormat: "garage-v1", notes: input.notes };
  const payload = Buffer.from(JSON.stringify({ format: 1, channel: "stable", releases: [...prior.releases, release] }) + "\n");
  parseCatalog(payload, { now, observedReleases: Object.fromEntries(prior.releases.map(r => [r.version, r])) });
  return { payload, bootstrap, workerPin: bootstrap.worker + "\n" };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [inputPath, historyPath, signaturePath, keysPath, output] = process.argv.slice(2);
  if (!output) throw new Error("Usage: build-update-catalog.mjs INPUT HISTORY HISTORY_SIGNATURE TRUSTED_KEYS OUTPUT_DIRECTORY");
  const json = async path => JSON.parse(await readFile(path, "utf8"));
  const result = await buildUpdateCatalog({ input: await json(inputPath), priorPayload: await readFile(historyPath),
    priorSignature: await json(signaturePath), trustedKeys: await json(keysPath) });
  await mkdir(output, { recursive: true });
  await writeFile(join(output, "catalog.json"), result.payload, { flag: "wx" });
  await writeFile(join(output, "bootstrap-release.json"), JSON.stringify(result.bootstrap, null, 2) + "\n", { flag: "wx" });
  await writeFile(join(output, "bootstrap-worker-image"), result.workerPin, { flag: "wx" });
}
