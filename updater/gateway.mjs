import { timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer, request } from "node:http";
import { isAbsolute, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { createUpstreamState, initializeGatewayState } from "./gateway-state.mjs";
import { parseUtcTimestamp } from "./releases.mjs";
import { isUuid, readJson } from "./state.mjs";
import { readStatusSnapshot, snapshotNeedsMaintenance } from "./public-status.mjs";
import { createStatusReader } from "./status-capability.mjs";

const PREFIX = "/__enderchest";
const NOTICE_PATH = PREFIX + "/update-notice";
const STATUS_PREFIX = PREFIX + "/update-status/";
const PROGRESS_ASSET_PATH = PREFIX + "/update-progress.js";
const CLOSED_NOTICE = Object.freeze({ maintenance: true, startsAt: null });
const UNCONFIRMED_GATE = Object.freeze({ notice: CLOSED_NOTICE, confirmed: false });
const CONTROL_SECRET = /^[0-9a-f]{64}$/;
const HOP_HEADERS = [
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "proxy-connection",
  "te", "trailer", "transfer-encoding", "upgrade",
];
const MAINTENANCE_PAGE = `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>EnderChest maintenance</title><h1>EnderChest is temporarily unavailable</h1>
<p>Maintenance is in progress. Please try again shortly.</p>
<p id="ender-maintenance-progress" role="status" hidden></p>
<script type="module" src="${PROGRESS_ASSET_PATH}"></script></html>`;

function parseOrigin(value, protocols) {
  const url = new URL(value);
  if (!protocols.includes(url.protocol) || url.username || url.password || url.pathname !== "/"
      || url.search || url.hash) throw new Error("Invalid gateway origin");
  return url;
}

function requestPath(req) {
  if (!req.url?.startsWith("/") || req.url.startsWith("//") || /[\\#\x00-\x20\x7f]/.test(req.url)) {
    return null;
  }
  return req.url.split("?", 1)[0];
}

function effectiveOrigin(host, publicOrigin) {
  if (typeof host !== "string" || !/^(?:[a-z0-9.-]+|\[[a-f0-9:.]+\])(?::\d{1,5})?$/i.test(host)) {
    return null;
  }
  try {
    if (publicOrigin && new URL(publicOrigin.protocol + "//" + host).host === publicOrigin.host) {
      return publicOrigin;
    }
    return new URL("http://" + host);
  } catch { return null; }
}

function stripHopHeaders(headers) {
  const result = { ...headers };
  const named = (headers.connection ?? "").toLowerCase().split(",").map(name => name.trim());
  for (const name of [...HOP_HEADERS, ...named]) delete result[name];
  return result;
}

function upstreamHeaders(req, origin) {
  const headers = stripHopHeaders(req.headers);
  for (const name of Object.keys(headers)) {
    if (name === "forwarded" || name === "expect" || name.startsWith("x-forwarded-")) delete headers[name];
  }
  if (headers["content-length"] === undefined
      && (req.headers["transfer-encoding"] !== undefined || req.headers["content-length"] !== undefined)) {
    // Node has decoded the inbound framing. Frame the stream explicitly for
    // outbound methods such as GET that do not enable chunking by default.
    headers["transfer-encoding"] = "chunked";
  }
  const protocol = origin.protocol.slice(0, -1);
  return {
    ...headers, host: origin.host,
    "x-forwarded-host": origin.host,
    "x-forwarded-proto": protocol,
    "x-forwarded-port": origin.port || (protocol === "https" ? "443" : "80"),
    "x-forwarded-for": req.socket.remoteAddress,
  };
}

function send(res, status, type, body, headers) {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, {
    "content-type": type, "cache-control": "no-store", "x-content-type-options": "nosniff", ...headers,
  });
  res.end(body);
}

function json(res, status, value, headers) {
  send(res, status, "application/json; charset=utf-8", JSON.stringify(value), headers);
}

function maintenancePage(req, res) {
  const headers = { "retry-after": "30" };
  if (req.headers.accept?.includes("text/html")) {
    send(res, 503, "text/html; charset=utf-8", MAINTENANCE_PAGE, {
      ...headers,
      "content-security-policy": "default-src 'none'; script-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'",
      "referrer-policy": "no-referrer",
    });
  } else {
    json(res, 503, { error: "Maintenance in progress." }, headers);
  }
}

function authorization(req) {
  const values = req.headersDistinct.authorization;
  return values?.length === 1 ? values[0] : undefined;
}

function hasControlSecret(req, controlSecret) {
  const match = /^Bearer ([0-9a-f]{64})$/i.exec(authorization(req) ?? "");
  return match !== null && timingSafeEqual(Buffer.from(match[1]), controlSecret);
}

async function requestedMaintenance(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 128) {
      req.resume();
      return undefined;
    }
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (typeof value?.enabled === "boolean" && Object.keys(value).length === 1) return value.enabled;
  } catch { /* An invalid body does not change the gate. */ }
  return undefined;
}

function proxy(backend, origin, req, res) {
  return new Promise(resolve => {
    let connected = false;
    let settled = false;
    let response;
    const upstream = request(backend, {
      // Passing the raw origin-form path as an option keeps the destination fixed.
      path: req.url, method: req.method, headers: upstreamHeaders(req, origin), agent: false,
    });
    function finish(indeterminate) {
      if (settled) return;
      settled = true;
      req.unpipe(upstream);
      if (!req.destroyed && !req.readableEnded) req.resume();
      resolve(indeterminate);
    }
    function fail() {
      if (settled) return;
      if (res.headersSent) res.destroy();
      else json(res, 502, { error: "EnderChest is unavailable." });
      finish(connected);
    }
    upstream.on("socket", socket => {
      if (socket.connecting) socket.once("connect", () => { connected = true; });
      else if (!socket.destroyed) connected = true;
    });
    upstream.on("error", fail);
    upstream.on("close", () => { if (!response?.complete) fail(); });
    upstream.on("response", incoming => {
      response = incoming;
      const early = !req.complete || !upstream.writableFinished;
      incoming.on("error", fail);
      incoming.on("close", () => { if (!incoming.complete) fail(); });
      incoming.on("end", () => {
        // A final response to a partial upload does not prove that the
        // backend's handling of the bytes it received has stopped.
        finish(early);
        if (!upstream.writableFinished) upstream.destroy();
      });
      if (res.destroyed) incoming.resume();
      else {
        res.writeHead(incoming.statusCode, stripHopHeaders(incoming.headers));
        incoming.pipe(res);
      }
    });

    const abortUpload = () => {
      if (!req.complete && !settled) upstream.destroy();
    };
    req.on("error", abortUpload);
    req.on("aborted", abortUpload);
    res.on("close", () => {
      abortUpload();
      // A complete upload can still be committing after its browser goes away.
      // Drain the backend body to its end even if the frontend is gone.
      if (response) {
        response.unpipe(res);
        response.resume();
      }
    });
    req.pipe(upstream);
  });
}

function closeServer(server) {
  return new Promise((done, reject) => server.close(error => {
    if (error && error.code !== "ERR_SERVER_NOT_RUNNING") reject(error);
    else done();
  }));
}

export async function createGateway({
  backend, statusRoot, stateRoot, installationId, publicOrigin = null, controlSecret, clock = Date.now,
}) {
  const upstreamOrigin = parseOrigin(backend, ["http:"]);
  const publishedOrigin = publicOrigin === null ? null : parseOrigin(publicOrigin, ["http:", "https:"]);
  if (!isUuid(installationId) || !isAbsolute(statusRoot) || !isAbsolute(stateRoot)
      || [statusRoot, stateRoot].some(root => root !== resolve(root) || root === sep)
      || (statusRoot + sep).startsWith(stateRoot + sep) || (stateRoot + sep).startsWith(statusRoot + sep)
      || typeof controlSecret !== "string"
      || !CONTROL_SECRET.test(controlSecret)) throw new Error("Invalid gateway configuration");

  const [upstream, readJobStatus] = await Promise.all([
    createUpstreamState(stateRoot),
    createStatusReader({ statusRoot, stateRoot, installationId, clock }),
  ]);
  const active = new Set();
  const secret = Buffer.from(controlSecret);
  let drainRevision = 0;
  let closing;

  async function gate() {
    try {
      const value = await readJson(join(statusRoot, "public-notice.json"), 1024);
      if (typeof value?.maintenance !== "boolean" || Object.keys(value).length !== 2
          || !Object.hasOwn(value, "startsAt")) return UNCONFIRMED_GATE;
      if (value.startsAt !== null) parseUtcTimestamp(value.startsAt);
      // The worker writes notice first. Check the snapshot before opening so
      // a stale or damaged normal notice cannot hide durable recovery state.
      if (!value.maintenance && snapshotNeedsMaintenance(await readStatusSnapshot(statusRoot, installationId))) {
        return UNCONFIRMED_GATE;
      }
      return { notice: value, confirmed: true };
    } catch { return UNCONFIRMED_GATE; }
  }

  async function handlePublic(req, res) {
    const path = requestPath(req);
    const origin = effectiveOrigin(req.headers.host, publishedOrigin);
    if (!path || !origin) return json(res, 400, { error: "Invalid request." });
    if (path === "/drain" || path === "/maintenance") return json(res, 404, { error: "Not found." });
    if (path === PREFIX || path.startsWith(PREFIX + "/")) {
      if (req.method === "GET" && path === NOTICE_PATH) return json(res, 200, (await gate()).notice);
      if (req.method === "GET" && path === PROGRESS_ASSET_PATH) {
        return send(res, 200, "text/javascript; charset=utf-8",
          await readFile(new URL("./browser-status.mjs", import.meta.url)));
      }
      if (req.method === "GET" && path.startsWith(STATUS_PREFIX)) {
        const result = await readJobStatus(path.slice(STATUS_PREFIX.length), authorization(req));
        if (result.status === 200) return json(res, 200, result.job);
        return json(res, result.status, { error: result.status === 401 ? "Unauthorized." : "Not found." });
      }
      return json(res, 404, { error: "Not found." });
    }

    const revision = drainRevision;
    if ((await gate()).notice.maintenance || revision !== drainRevision || closing) return maintenancePage(req, res);
    if (req.destroyed || res.destroyed) return;
    const operation = (async () => {
      await upstream.begin();
      let indeterminate = false;
      try {
        if (!req.destroyed && !res.destroyed) indeterminate = await proxy(upstreamOrigin, origin, req, res);
      } finally {
        await upstream.finish(indeterminate);
      }
    })();
    // No asynchronous step separates admission and registration.
    active.add(operation);
    try { await operation; } finally { active.delete(operation); }
  }

  async function drainState() {
    const { notice: { maintenance }, confirmed } = await gate();
    // Invalidate any open-notice read still in progress before reporting a
    // closed gate. Rejected public requests do not hold the drain open.
    if (maintenance) drainRevision++;
    return {
      confirmed,
      state: { maintenance, activeRequests: active.size, uncertain: !confirmed || upstream.uncertain },
    };
  }

  async function handleControl(req, res) {
    if (!hasControlSecret(req, secret)) return json(res, 401, { error: "Unauthorized." });
    if (req.method === "GET" && req.url === "/drain") {
      return json(res, 200, (await drainState()).state);
    }
    if (req.method === "POST" && req.url === "/maintenance") {
      const enabled = await requestedMaintenance(req);
      if (enabled === undefined) return json(res, 400, { error: "Invalid request." });
      const { confirmed, state } = await drainState();
      return json(res, confirmed && enabled === state.maintenance ? 200 : 409, state);
    }
    return json(res, 404, { error: "Not found." });
  }

  function serverFor(handle, options) {
    return createServer(options, (req, res) => {
      req.on("error", () => {});
      handle(req, res).catch(() => {
        if (res.headersSent) res.destroy();
        else json(res, 503, { error: "EnderChest is unavailable." });
      });
    });
  }
  const server = serverFor(handlePublic, { requestTimeout: 0 });
  const controlServer = serverFor(handleControl, {});
  return Object.assign(server, {
    controlServer,
    closeGateway() {
      closing ??= (async () => {
        await Promise.all([closeServer(server), closeServer(controlServer)]);
        await Promise.allSettled(active);
      })();
      return closing;
    },
  });
}

async function main() {
  const env = process.env;
  const stateRoot = env.ENDER_UPDATE_GATEWAY_STATE_ROOT || "/var/lib/enderchest/gateway";
  if (process.argv.length > 2) {
    if (process.argv.length === 3 && process.argv[2] === "--initialize-state") {
      await initializeGatewayState(stateRoot);
      return;
    }
    throw new Error("Invalid gateway command");
  }
  const controlSecret = await readFile(env.ENDER_UPDATE_CONTROL_SECRET_FILE
    || "/run/secrets/enderchest-gateway-control", "utf8");
  const gateway = await createGateway({
    backend: env.ENDER_UPDATE_GATEWAY_BACKEND || "http://app:3000",
    statusRoot: env.ENDER_UPDATE_STATUS_ROOT || "/var/lib/enderchest/status",
    stateRoot,
    installationId: env.ENDER_UPDATE_INSTALLATION_ID,
    publicOrigin: env.ENDER_UPDATE_PUBLIC_ORIGIN || null,
    controlSecret: controlSecret.replace(/\r?\n$/, ""),
  });
  try {
    gateway.controlServer.listen(9001, "0.0.0.0");
    await once(gateway.controlServer, "listening");
    gateway.listen(3000, "0.0.0.0");
    await once(gateway, "listening");
  } catch (error) {
    await gateway.closeGateway();
    throw error;
  }
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.once(signal, () => {
      gateway.closeGateway().catch(() => { process.exitCode = 1; });
    });
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch(() => {
    console.error("EnderChest gateway could not start.");
    process.exitCode = 1;
  });
}
