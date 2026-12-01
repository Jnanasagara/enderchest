import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { idleJournalVersion, lockJournal, runController } from "./controller.mjs";
import { createEngine } from "./engine.mjs";
import { atomicWriteJson, loadConfig, readJson } from "./state.mjs";

const CATALOG_LIMIT = 1024 * 1024;
const SIGNATURE_LIMIT = 4096;
const INTERVAL = 15_000;

async function download(address, limit, fetcher, signal) {
  const url = new URL(address);
  if (url.protocol !== "https:" || url.username || url.password || url.hash) {
    throw new Error("Invalid signed catalog URL");
  }
  const response = await fetcher(url.href, { redirect: "error", signal, headers: { Accept: "application/json" } });
  if (!response.ok || Number(response.headers.get("content-length")) > limit || !response.body) {
    await response.body?.cancel();
    throw new Error("Signed catalog response has invalid status or size");
  }
  const chunks = [];
  let length = 0;
  for await (const chunk of response.body) {
    length += chunk.byteLength;
    if (length > limit) throw new Error("Signed catalog response exceeded its size limit");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, length);
}

export async function fetchCatalog(source, { signal, fetcher = fetch } = {}) {
  const operation = new AbortController();
  const signals = [operation.signal, AbortSignal.timeout(20_000)];
  if (signal) signals.push(signal);
  const deadline = AbortSignal.any(signals);
  try {
    const [payload, signatureBytes] = await Promise.all([
      download(source.catalogUrl, CATALOG_LIMIT, fetcher, deadline),
      download(source.signatureUrl, SIGNATURE_LIMIT, fetcher, deadline),
    ]);
    const signature = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(signatureBytes));
    return { payload, signature };
  } finally {
    operation.abort();
  }
}

export async function runWorker(config, { signal, heartbeatMs = INTERVAL, engine, fetcher } = {}) {
  const stopped = new AbortController();
  const working = signal ? AbortSignal.any([signal, stopped.signal]) : stopped.signal;
  const heartbeatPath = join(config.paths.status, "worker-health.json");
  const beat = () => atomicWriteJson(heartbeatPath, {
    installationId: config.installationId, seenAt: new Date().toISOString(),
  }, 0o644);
  let pending;
  let timer;
  let failure;
  try {
    await runController(config, {
      signal: working,
      engine: engine ?? createEngine(config, { signal: working }),
      fetchCatalog: () => fetchCatalog(config.source, { signal: working, fetcher }),
      async onReady() {
        await beat();
        timer = setInterval(() => {
          if (pending) return;
          pending = beat().catch(error => {
            failure = error;
            stopped.abort();
          }).finally(() => { pending = null; });
        }, heartbeatMs);
      },
    });
  } finally {
    clearInterval(timer);
    await pending;
  }
  if (failure) throw failure;
}

export async function runManualBackup(config, { signal, engine = createEngine(config, { signal }) } = {}) {
  const lock = await lockJournal(config.paths.journal);
  try {
    const version = await idleJournalVersion(config);
    return await engine.manualBackup(version, maintenance => atomicWriteJson(join(config.paths.status, "public-notice.json"),
      { maintenance, startsAt: null }, 0o644));
  } finally {
    await lock.close();
  }
}

async function healthCheck(config) {
  const report = await readJson(join(config.paths.status, "worker-health.json"), 4096);
  const time = Date.parse(report?.seenAt);
  if (report?.installationId !== config.installationId || !Number.isFinite(time)
    || time > Date.now() + 5000 || Date.now() - time >= 90_000) throw new Error("Updater worker health is stale");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const close = new AbortController();
  process.once("SIGTERM", () => close.abort());
  process.once("SIGINT", () => close.abort());
  try {
    const config = await loadConfig(process.env.ENDER_UPDATE_CONFIG ?? "/etc/enderchest-updater/config.json");
    if (process.argv[2] === "healthcheck") await healthCheck(config);
    else if (process.argv[2] === "manual-backup") {
      const result = await runManualBackup(config, { signal: close.signal });
      process.stdout.write("Verified EnderChest backup " + result.id + "\n");
    } else await runWorker(config, { signal: close.signal });
  } catch {
    process.stderr.write("EnderChest updater stopped because its configuration or protected state was unavailable.\n");
    process.exitCode = 1;
  }
}
