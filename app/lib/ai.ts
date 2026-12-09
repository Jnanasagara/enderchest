import http from "node:http";
import https from "node:https";
import type { IncomingMessage } from "node:http";

export type ChatMessage = { role: "user" | "assistant"; content: string };
export function aiConfig() {
  const model = process.env.ENDER_AI_MODEL?.trim();
  if (!model) return null;
  return { model, socket: process.env.ENDER_AI_SOCKET_PATH, url: process.env.ENDER_AI_BASE_URL || "http://host.docker.internal:11434" };
}

export function validateMessages(value: unknown): ChatMessage[] | null {
  if (!Array.isArray(value) || !value.length || value.length > 19 || value.length % 2 !== 1) return null;
  let total = 0;
  for (const [i, message] of value.entries()) {
    if (!message || message.role !== (i % 2 ? "assistant" : "user") || typeof message.content !== "string"
      || !message.content.trim() || message.content.length > 8000) return null;
    total += message.content.length;
  }
  if (total > 16000) return null;
  return value.map(({ role, content }) => ({ role, content }));
}

export function ollamaRequest(path: "/api/tags" | "/api/chat", body: unknown, signal: AbortSignal): Promise<IncomingMessage> {
  const config = aiConfig();
  if (!config) return Promise.reject(new Error("AI is not configured"));
  const url = new URL(path, config.url);
  if (!["http:", "https:"].includes(url.protocol)) return Promise.reject(new Error("Invalid AI endpoint"));
  const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const request = (config.socket || url.protocol === "http:" ? http : https).request(config.socket ? {
      socketPath: config.socket, path, method: bytes ? "POST" : "GET", signal,
      headers: { "Content-Type": "application/json", ...(bytes ? { "Content-Length": bytes.length } : {}) },
    } : {
      hostname: url.hostname, port: url.port || undefined, path, method: bytes ? "POST" : "GET", signal,
      headers: { "Content-Type": "application/json", ...(bytes ? { "Content-Length": bytes.length } : {}) },
    }, resolve);
    request.on("error", reject);
    request.end(bytes);
  });
}

let generating = false;
export function claimGeneration(): (() => void) | null {
  if (generating) return null;
  generating = true;
  return () => { generating = false; };
}

// Incremental NDJSON decoding also handles UTF-8 and JSON split across TCP chunks.
export async function* ollamaText(upstream: IncomingMessage): AsyncGenerator<{ text?: string; done?: boolean }> {
  const decoder = new TextDecoder();
  let pending = "", output = 0, completed = false;
  function* lines() {
    let end;
    while ((end = pending.indexOf("\n")) >= 0) {
      const line = pending.slice(0, end).trim(); pending = pending.slice(end + 1);
      if (!line) continue;
      const item = JSON.parse(line);
      if (item.error) throw new Error("AI generation failed");
      if (typeof item.message?.content === "string" && item.message.content) {
        output += item.message.content.length;
        if (output > 32768) throw new Error("AI response too large");
        yield { text: item.message.content };
      }
      if (item.done) { completed = true; yield { done: true }; return; }
    }
  }
  for await (const chunk of upstream) {
    pending += decoder.decode(chunk, { stream: true });
    if (pending.length > 65536) throw new Error("AI response line too large");
    yield* lines();
    if (completed) return;
  }
  pending += decoder.decode();
  if (pending.trim()) { pending += "\n"; yield* lines(); }
  if (!completed) throw new Error("AI response ended early");
}
