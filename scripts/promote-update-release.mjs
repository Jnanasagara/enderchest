import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { verifyCatalog } from "../updater/releases.mjs";
import { verifyReleaseArtifacts } from "./verify-update-release.mjs";

const repository = "jnanasagara/enderchest";
const hash = bytes => createHash("sha256").update(bytes).digest("hex");

// Public 404 is the only proof of absence. Auth/rate/network failures fail closed.
export async function assertUnpublishedVersion(version, { fetcher = fetch } = {}) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error("Candidate version required");
  for (const path of ["releases/tags/", "git/ref/tags/"]) {
    const response = await fetcher(`https://api.github.com/repos/${repository}/${path}v${version}`,
      { redirect: "error", signal: AbortSignal.timeout(30_000) });
    if (response.status !== 404) throw new Error(response.ok ? "Existing candidate version cannot be replaced" : "Candidate absence lookup failed");
  }
}

/** Both dispatches authenticate the same public candidate; only promote writes. */
export async function processPublishedCandidate({ operation, version, sourceSha, testedManifestSha,
  trustedKeys, historyPayload, historySignature, historySha256, api, verifyImages, fetcher = fetch, now = Date.now() }) {
  if (!["prepare", "promote"].includes(operation) || !/^\d+\.\d+\.\d+$/.test(version)
    || !/^[a-f0-9]{40}$/.test(sourceSha) || typeof verifyImages !== "function") throw new Error("Explicit candidate version, source commit and operation required");
  if (operation === "promote" && !/^[a-f0-9]{64}$/.test(testedManifestSha ?? "")) throw new Error("Tested candidate manifest SHA-256 required for promotion");
  if (!historyPayload || hash(historyPayload) !== historySha256) throw new Error("Reviewed history pin mismatch");
  const history = verifyCatalog(historyPayload, historySignature, trustedKeys, { now });
  const tag = "v" + version;
  const release = await api("releases/tags/" + tag);
  const tagRef = await api("git/ref/tags/" + tag);
  if (release.draft !== false || release.prerelease !== true || release.tag_name !== tag
    || release.target_commitish !== sourceSha || tagRef.object?.type !== "commit"
    || tagRef.object.sha !== sourceSha) throw new Error("Published prerelease candidate source ref mismatch");
  const ref = await api("git/ref/heads/updates-stable");
  if (!/^[a-f0-9]{40}$/.test(ref.object?.sha)) throw new Error("Feed parent unavailable");
  const feed = {};
  for (const name of ["catalog.json", "catalog.sig.json"]) {
    const entry = await api(`contents/${name}?ref=${ref.object.sha}`);
    if (entry.encoding !== "base64" || typeof entry.content !== "string") throw new Error("Feed bytes unavailable");
    feed[name] = Buffer.from(entry.content, "base64");
  }
  verifyCatalog(feed["catalog.json"], JSON.parse(feed["catalog.sig.json"]), trustedKeys, { now });
  if (!feed["catalog.json"].equals(historyPayload)) throw new Error("Current feed differs from reviewed candidate history");
  const candidate = await verifyReleaseArtifacts({ baseUrl: `https://github.com/${repository}/releases/download/${tag}/`, trustedKeys, now, fetcher });
  if (candidate.bootstrap.version !== version || candidate.catalog.releases.at(-1)?.version !== version
    || candidate.catalog.releases.length !== history.releases.length + 1
    || !isDeepStrictEqual(candidate.catalog.releases.slice(0, -1), history.releases)) throw new Error("Candidate version or complete prior history mismatch");
  if (operation === "promote" && candidate.manifestSha256 !== testedManifestSha) throw new Error("Tested candidate manifest differs from published bytes");
  // The injected transport must perform anonymous digest pulls and provenance checks.
  await verifyImages(candidate.bootstrap, sourceSha);
  if (operation === "prepare") return { manifestSha256: candidate.manifestSha256, sourceSha };
  const parent = await api("git/commits/" + ref.object.sha);
  const tree = [];
  for (const path of ["catalog.json", "catalog.sig.json"]) {
    const blob = await api("git/blobs", { content: candidate.metadata[path].toString("base64"), encoding: "base64" }, "POST");
    tree.push({ path, mode: "100644", type: "blob", sha: blob.sha });
  }
  const nextTree = await api("git/trees", { base_tree: parent.tree.sha, tree }, "POST");
  const next = await api("git/commits", { message: `Promote tested stable ${version} (${testedManifestSha})`, tree: nextTree.sha, parents: [ref.object.sha] }, "POST");
  // Saved-parent commit + non-force update refuses an intervening publisher.
  await api("git/refs/heads/updates-stable", { sha: next.sha, force: false }, "PATCH");
  return { manifestSha256: candidate.manifestSha256, sourceSha, commit: next.sha };
}

export function verifyPublicImages(bootstrap, sourceSha, run = args => execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).trim()) {
  for (const role of ["app", "worker", "gateway"]) {
    const ref = bootstrap[role];
    run(["pull", "--platform", "linux/amd64", ref]);
    const image = JSON.parse(run(["image", "inspect", ref]))[0];
    if (image.Os !== "linux" || image.Architecture !== "amd64" || !image.RepoDigests?.includes(ref)
      || image.Config.Labels?.["org.opencontainers.image.version"] !== bootstrap.version
      || image.Config.Labels?.["org.opencontainers.image.revision"] !== sourceSha) throw new Error("Public candidate image identity or source revision mismatch");
  }
  const app = (...cmd) => run(["run", "--rm", "--network", "none", "--entrypoint", "node", bootstrap.app, ...cmd]);
  if (app("-p", 'require("/app/package.json").version') !== bootstrap.version
    || !isDeepStrictEqual(JSON.parse(app("/app/scripts/apply-migrations.mjs", "inventory")), bootstrap.migrations)) throw new Error("Public app package or SQL inventory mismatch");
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const e = process.env;
  if (!e.DOCKER_CONFIG) throw new Error("Isolated anonymous Docker credentials directory required");
  // The workflow supplies a freshly empty Docker config; no registry login is used.
  const api = async (path, input, method = "GET") => JSON.parse(execFileSync("gh", ["api", `repos/${repository}/${path}`, "--method", method,
    ...(input ? ["--input", "-"] : [])], { input: input ? JSON.stringify(input) : undefined, encoding: "utf8" }));
  const result = await processPublishedCandidate({ operation: e.OPERATION, version: e.VERSION,
    sourceSha: e.CANDIDATE_SOURCE_SHA, testedManifestSha: e.TESTED_MANIFEST_SHA256,
    trustedKeys: JSON.parse(await readFile(".release-work/trusted-keys.json")),
    historyPayload: await readFile(".release-work/history.json"), historySignature: JSON.parse(await readFile(".release-work/history.sig.json")),
    historySha256: e.HISTORY_SHA256, api, verifyImages: verifyPublicImages });
  console.log(JSON.stringify(result));
}
