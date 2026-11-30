import { createHash, verify } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { parseReleasePublicKey, verifyCatalog } from "../updater/releases.mjs";
import { validateBootstrapRelease } from "./bootstrap-policy.mjs";

/** Anonymous retrieval only; a release is ineligible for promotion until this succeeds. */
export async function verifyReleaseArtifacts({ baseUrl, trustedKeys, now = Date.now(), fetcher = fetch }) {
  const base = new URL(baseUrl);
  if (base.protocol !== "https:" || base.username || base.password || !base.pathname.endsWith("/")) throw new Error("HTTPS release asset base URL required");
  async function response(name) {
    const r = await fetcher(new URL(name, base).href, { redirect: "follow", signal: AbortSignal.timeout(120_000) });
    if (!r.ok || !r.body) throw new Error("Anonymous artifact retrieval failed: " + name);
    if (r.url && new URL(r.url).protocol !== "https:") throw new Error("Artifact redirect must remain HTTPS");
    return r;
  }
  async function bytes(name) {
    const chunks = []; let size = 0;
    for await (const chunk of (await response(name)).body) {
      size += chunk.length;
      if (size > 1024 * 1024) throw new Error("Metadata artifact exceeds limit");
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }
  const sums = await bytes("SHA256SUMS.txt");
  const signature = JSON.parse(await bytes("SHA256SUMS.sig.json"));
  if (Object.keys(signature).sort().join() !== "keyId,signature" || !Object.hasOwn(trustedKeys, signature.keyId)
    || typeof signature.signature !== "string" || signature.signature.length !== 88
    || !verify(null, sums, parseReleasePublicKey(trustedKeys[signature.keyId]), Buffer.from(signature.signature, "base64"))) throw new Error("Artifact checksum signature failed");
  if (!/^(?:[a-f0-9]{64}  [A-Za-z0-9][A-Za-z0-9._-]*\n)+$/.test(sums.toString("utf8"))) throw new Error("Invalid checksum manifest");
  const lines = sums.toString("utf8").trimEnd().split("\n").map(line => line.split("  "));
  if (new Set(lines.map(([, name]) => name)).size !== lines.length) throw new Error("Duplicate artifact checksum");
  const metadata = {};
  for (const [expected, name] of lines) {
    const hash = createHash("sha256");
    if (["catalog.json", "catalog.sig.json", "bootstrap-release.json", "bootstrap-worker-image"].includes(name)) {
      metadata[name] = await bytes(name); hash.update(metadata[name]);
    } else {
      for await (const chunk of (await response(name)).body) hash.update(chunk);
    }
    if (hash.digest("hex") !== expected) throw new Error("Artifact checksum mismatch: " + name);
  }
  if (!metadata["catalog.json"] || !metadata["catalog.sig.json"] || !metadata["bootstrap-release.json"] || !metadata["bootstrap-worker-image"]) throw new Error("Complete authenticated release assets required");
  const catalog = verifyCatalog(metadata["catalog.json"], JSON.parse(metadata["catalog.sig.json"]), trustedKeys, { now });
  const bootstrap = validateBootstrapRelease(JSON.parse(metadata["bootstrap-release.json"]));
  const release = catalog.releases.at(-1);
  const required = ["catalog.json", "catalog.sig.json", "bootstrap-release.json", "bootstrap-worker-image", `EnderChest-${bootstrap.version}.zip`, `EnderChest-${bootstrap.version}.tar.gz`].sort();
  if (!isDeepStrictEqual(lines.map(([, name]) => name).sort(), required)
    || release?.version !== bootstrap.version || release?.image !== bootstrap.app
    || !isDeepStrictEqual(release?.migrations, bootstrap.migrations)
    || !isDeepStrictEqual(bootstrap.trustedKeys, trustedKeys)
    || metadata["bootstrap-worker-image"].toString() !== bootstrap.worker + "\n") throw new Error("Release bootstrap, images or asset inventory mismatch");
  return { catalog, bootstrap, metadata, manifestSha256: createHash("sha256").update(sums).digest("hex") };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [baseUrl, keysPath] = process.argv.slice(2);
  if (!keysPath) throw new Error("Usage: verify-update-release.mjs HTTPS_ASSET_BASE_URL TRUSTED_KEYS");
  await verifyReleaseArtifacts({ baseUrl, trustedKeys: JSON.parse(await readFile(keysPath)) });
  console.log("Anonymous release retrieval, signatures, checksums and bootstrap verified");
}
