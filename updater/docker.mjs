import { request } from "node:http";

const API = "/v1.48";
const JSON_LIMIT = 4 * 1024 * 1024;
const FRAME_LIMIT = 8 * 1024 * 1024;
const FIFTEEN_MINUTES = 15 * 60_000;
export const IMAGE_REFERENCE = /^ghcr\.io\/jnanasagara\/enderchest@sha256:[0-9a-f]{64}$/;
export const CONTAINER_ID = /^[0-9a-f]{64}$/;
export const IMAGE_ID = /^sha256:[0-9a-f]{64}$/;
const escape = encodeURIComponent;
const pathFor = (id, action) => "/containers/" + escape(id) + "/" + action;

class DockerError extends Error {
  constructor(status) {
    super("Docker Engine request failed (HTTP " + status + ")");
    this.status = status;
  }
}

async function collect(stream, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > limit) throw new Error("Docker response exceeded its limit");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

async function* stdoutFrames(stream) {
  let header = Buffer.alloc(0);
  let remaining = 0;
  let channel;
  for await (let chunk of stream) {
    while (chunk.length) {
      if (remaining === 0) {
        const take = Math.min(8 - header.length, chunk.length);
        header = Buffer.concat([header, chunk.subarray(0, take)]);
        chunk = chunk.subarray(take);
        if (header.length < 8) continue;
        channel = header[0];
        remaining = header.readUInt32BE(4);
        if (![1, 2].includes(channel) || header[1] || header[2] || header[3] || remaining > FRAME_LIMIT) {
          throw new Error("Invalid Docker multiplexed frame");
        }
        header = Buffer.alloc(0);
      }
      const take = Math.min(remaining, chunk.length);
      if (channel === 1 && take > 0) yield chunk.subarray(0, take);
      chunk = chunk.subarray(take);
      remaining -= take;
    }
  }
  if (remaining || header.length) throw new Error("Truncated Docker multiplexed response");
}

export class DockerClient {
  constructor({ socketPath = "/var/run/docker.sock", host, port, timeout = 30_000, signal } = {}) {
    this.transport = host ? { host, port } : { socketPath };
    this.timeout = timeout;
    this.signal = signal;
  }

  async exchange(method, path, body, consume, { timeout = this.timeout, upgrade = false } = {}) {
    const limit = AbortSignal.timeout(timeout);
    const signal = this.signal ? AbortSignal.any([limit, this.signal]) : limit;
    const bytes = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const headers = { Connection: upgrade ? "Upgrade" : "close" };
    if (upgrade) headers.Upgrade = "tcp";
    if (bytes) Object.assign(headers, { "Content-Type": "application/json", "Content-Length": bytes.length });
    let response;
    let req;
    try {
      response = await new Promise((resolve, reject) => {
        req = request({ ...this.transport, method, path: API + path, headers, agent: false, signal });
        req.once("response", res => {
          if (res.statusCode < 200 || res.statusCode >= 300) {
            res.destroy();
            reject(new DockerError(res.statusCode));
          } else resolve(res);
        });
        req.once("upgrade", (_res, socket, head) => {
          // A Docker exec upgrade is a receive-only stream here. Do not send stdin.
          socket.pause();
          if (head.length) socket.unshift(head);
          resolve(socket);
        });
        req.once("error", reject);
        req.end(bytes);
      });
      const abort = () => response.destroy(new Error("Docker operation expired or stopped"));
      signal.addEventListener("abort", abort, { once: true });
      try {
        signal.throwIfAborted();
        return await consume(response);
      } finally {
        signal.removeEventListener("abort", abort);
      }
    } finally {
      response?.destroy();
      req?.destroy();
    }
  }

  async json(method, path, body, options) {
    return this.exchange(method, path, body, async stream => {
      const buffer = await collect(stream, JSON_LIMIT);
      return buffer.length ? JSON.parse(buffer.toString("utf8")) : undefined;
    }, options);
  }

  async inspectOrAbsent(path) {
    try {
      return await this.json("GET", path);
    } catch (error) {
      if (error.status === 404) return null;
      throw error;
    }
  }

  info() { return this.json("GET", "/info"); }
  version() { return this.json("GET", "/version"); }
  network(id) { return this.json("GET", "/networks/" + escape(id)); }
  container(id) { return this.inspectOrAbsent(pathFor(id, "json")); }
  image(ref) { return this.inspectOrAbsent("/images/" + escape(ref) + "/json"); }
  start(id) { return this.json("POST", pathFor(id, "start")); }
  stop(id) { return this.json("POST", pathFor(id, "stop") + "?t=30", undefined, { timeout: 45_000 }); }
  rename(id, name) { return this.json("POST", pathFor(id, "rename") + "?name=" + escape(name)); }
  remove(id) { return this.json("DELETE", "/containers/" + escape(id) + "?v=false&force=false"); }
  create(name, spec, platform) {
    const params = new URLSearchParams({ name, platform });
    return this.json("POST", "/containers/create?" + params, spec);
  }

  async pull(ref, platform) {
    if (!IMAGE_REFERENCE.test(ref)) throw new Error("Docker pull requires an approved digest");
    const [repo, digest] = ref.split("@");
    const params = new URLSearchParams({ fromImage: repo, tag: digest, platform });
    await this.exchange("POST", "/images/create?" + params, undefined, async stream => {
      let pending = "";
      let count = 0;
      const message = line => {
        if (!line.trim()) return;
        if (++count > 250_000 || line.length > 64 * 1024) throw new Error("Docker pull exceeded progress limits");
        const entry = JSON.parse(line);
        if (entry.error || entry.errorDetail) throw new Error("Docker image pull failed");
      };
      stream.setEncoding("utf8");
      for await (const chunk of stream) {
        pending += chunk;
        const lines = pending.split("\n");
        pending = lines.pop();
        for (const line of lines) message(line);
        if (pending.length > 64 * 1024) throw new Error("Docker pull exceeded progress limits");
      }
      message(pending);
      if (!count) throw new Error("Docker image pull had no result");
    }, { timeout: FIFTEEN_MINUTES });
  }

  async exec(id, cmd, { timeout = this.timeout, output, maxBytes = 1024 * 1024, env } = {}) {
    const { Id: execution } = await this.json("POST", pathFor(id, "exec"), {
      Cmd: cmd, AttachStdout: true, AttachStderr: true, Tty: false, ...(env ? { Env: env } : {}),
    });
    if (!CONTAINER_ID.test(execution)) throw new Error("Invalid Docker execution identity");
    let bytes = 0;
    const chunks = [];
    await this.exchange("POST", "/exec/" + execution + "/start", { Detach: false, Tty: false }, async stream => {
      for await (const chunk of stdoutFrames(stream)) {
        bytes += chunk.length;
        if (bytes > maxBytes) throw new Error("Docker execution output exceeded its limit");
        if (!output) chunks.push(chunk);
        else await output(chunk);
      }
    }, { upgrade: true, timeout });
    const state = await this.json("GET", "/exec/" + execution + "/json");
    if (state.ContainerID !== id || state.Running !== false || state.ExitCode !== 0) {
      throw new Error("Docker execution did not complete successfully");
    }
    return Buffer.concat(chunks);
  }

  async logs(id, limit = 128 * 1024) {
    return this.exchange("GET", pathFor(id, "logs") + "?stdout=true", undefined,
      stream => collect(stdoutFrames(stream), limit));
  }
}
