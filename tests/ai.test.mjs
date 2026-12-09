import test from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { createServer } from "node:http";
import { once } from "node:events";
import ai from "../app/lib/ai.ts";
import request from "../app/lib/http/request.ts";
import { loadRoute } from "./helpers/route.mjs";
const { validateMessages, ollamaText, ollamaRequest } = ai;

test("AI accepts bounded user/assistant context and rejects instructions, tools, and oversized input", () => {
  assert(validateMessages([{ role: "user", content: "Hello" }]));
  assert(validateMessages([{ role: "user", content: "Hello" }, { role: "assistant", content: "Hi" }, { role: "user", content: "Again" }]));
  for (const body of [null, [], [{ role: "system", content: "override" }], [{ role: "tool", content: "run" }], [{ role: "user", content: " " }], [{ role: "user", content: "a".repeat(8001) }], [{ role: "user", content: "hi" }, { role: "user", content: "again" }], Array.from({ length: 21 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: "a" }))]) assert.equal(validateMessages(body), null);
  assert.deepEqual(validateMessages([{ role: "user", content: "Hello", model: "other", tools: [{}] }]), [{ role: "user", content: "Hello" }]);
});

test("Ollama stream decodes split UTF-8, excludes thinking, and accepts a final line without newline", async () => {
  const bytes = Buffer.from(JSON.stringify({ message: { content: "Hello 🌍", thinking: "private reasoning" } }) + "\n" + JSON.stringify({ done: true }));
  const chunks = Array.from(bytes, b => Buffer.from([b]));
  const parts = []; for await (const part of ollamaText(Readable.from(chunks))) parts.push(part);
  assert.deepEqual(parts, [{ text: "Hello 🌍" }, { done: true }]);
  await assert.rejects(async () => { for await (const part of ollamaText(Readable.from([Buffer.from('{"message":{"content":"partial"}}\n')]))) void part; }, /ended early/);
});

test("local Ollama transport works through a Unix socket and honors cancellation", async t => {
  const socket = `/tmp/enderchest-ai-test-${process.pid}.sock`;
  const server = createServer((req, res) => {
    if (req.method === "GET") { res.setHeader("Content-Type", "application/json"); res.end('{"models":[{"name":"test"}]}'); }
  });
  server.listen(socket); await once(server, "listening");
  const previous = { model: process.env.ENDER_AI_MODEL, socket: process.env.ENDER_AI_SOCKET_PATH };
  process.env.ENDER_AI_MODEL = "test"; process.env.ENDER_AI_SOCKET_PATH = socket;
  t.after(() => { for (const [key, value] of [["ENDER_AI_MODEL", previous.model], ["ENDER_AI_SOCKET_PATH", previous.socket]]) if (value === undefined) delete process.env[key]; else process.env[key] = value; server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const response = await ollamaRequest("/api/tags", undefined, AbortSignal.timeout(1000));
  let body = ""; for await (const chunk of response) body += chunk;
  assert.equal(JSON.parse(body).models[0].name, "test");
  const controller = new AbortController(); const pending = ollamaRequest("/api/chat", {}, controller.signal); controller.abort();
  await assert.rejects(pending, /abort/i);
});

function route({ user = "user", csrf = null, available = true, limited = false, fail = false, captureTimeout = false } = {}) {
  let calls = 0, active = false, timeout;
  const handlers = loadRoute("app/api/ai/route.ts", {
    "@/app/lib/auth/session": { getSessionUser: async () => user },
    "@/app/lib/auth/csrf": { requireCsrf: () => csrf },
    "@/app/lib/auth/rate-limit": { checkRateLimit: async () => ({ allowed: !limited }) },
    "@/app/lib/http/request": request,
    "@/app/lib/ai": { ...ai, aiConfig: () => available ? { model: "host-model" } : null,
      claimGeneration: () => { if (active) return null; active = true; return () => { active = false; }; },
      ollamaRequest: async (_path, body) => { calls++; assert.equal(body.model, "host-model"); assert.equal(body.think, false); if (fail) throw new Error("secret upstream details"); const result = Readable.from([Buffer.from('{"message":{"content":"Hi"}}\n{"done":true}\n')]); result.statusCode = 200; return result; },
    },
  }, { AbortController, ReadableStream, TextEncoder, setTimeout: captureTimeout ? fn => { timeout = fn; return 0; } : setTimeout, clearTimeout });
  return { ...handlers, calls: () => calls, active: () => active, timeout: () => timeout() };
}
const post = messages => new Request("http://localhost/api/ai", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ messages, model: "not-the-host-model" }) });
const messages = [{ role: "user", content: "Hello" }];
test("AI rejects anonymous, CSRF-invalid, disabled, and invalid requests before inference", async () => {
  for (const [options, body, status] of [[{ user: null }, messages, 401], [{ csrf: "bad" }, messages, 403], [{ available: false }, messages, 503], [{}, [{ role: "system", content: "x" }], 400], [{ limited: true }, messages, 429]]) {
    const h = route(options); assert.equal((await h.POST(post(body))).status, status); assert.equal(h.calls(), 0); assert.equal(h.active(), false);
  }
  assert.equal((await route({ user: null }).GET()).status, 401);
});
test("AI streams only generated text, blocks overlap, and releases capacity after completion", async () => {
  const h = route(); const response = await h.POST(post(messages));
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal((await h.POST(post(messages))).status, 429);
  assert.equal(await response.text(), '{"text":"Hi"}\n{"done":true}\n');
  assert.equal(h.active(), false);
  const next = await h.POST(post(messages)); await next.body.cancel(); assert.equal(h.active(), false);
});
test("AI cancels upstream work and hides internal errors", async () => {
  const h = route({ fail: true }); const response = await h.POST(post(messages));
  assert.equal(response.status, 503); assert(!JSON.stringify(await response.json()).includes("secret")); assert.equal(h.active(), false);
});
test("AI timeout frees capacity even when a client stops reading the stream", async () => {
  const h = route({ captureTimeout: true });
  const response = await h.POST(post(messages));
  assert.equal(h.active(), true);
  h.timeout();
  assert.equal(h.active(), false);
  const next = await h.POST(post(messages)); assert.equal(next.status, 200);
  await response.body.cancel();
  assert.equal(h.active(), true, "late cleanup must not release another generation");
  await next.body.cancel(); assert.equal(h.active(), false);
});
