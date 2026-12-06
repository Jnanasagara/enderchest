import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import ts from "typescript";

function loadModule(file, dependencies, globals = {}) {
  const source = ts.transpileModule(readFileSync(file, "utf8"), { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true,
  } }).outputText;
  const moduleObject = { exports: {} };
  vm.runInNewContext(source, { module: moduleObject, exports: moduleObject.exports, Error, Headers, FormData, console, setTimeout, clearTimeout, ...globals,
    require(name) { if (Object.hasOwn(dependencies, name)) return dependencies[name]; throw new Error(`Unexpected dependency ${name}`); },
  }, { filename: path.resolve(file) });
  return moduleObject.exports;
}

class ApiError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function nodes(node) {
  if (Array.isArray(node)) return node.flatMap(nodes);
  if (!node || typeof node !== "object") return [];
  return [node, ...nodes(node.props?.children)];
}

function text(node) {
  if (Array.isArray(node)) return node.map(text).join("");
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (node.props?.["aria-hidden"] === "true") return "";
  return typeof node === "object" ? text(node.props?.children) : String(node);
}

function driveHarness(intercept = () => undefined) {
  const hooks = [], effects = [], requests = [], uploads = [], deleted = new Set();
  const root = { id: "root", name: "root" }, a = { id: "A", name: "Folder A" }, b = { id: "B", name: "Folder B" };
  const file = name => ({ id: name, name, size: 10 });
  const library = { quota: { allocated_bytes: "1000", used_bytes: "10" }, folders: [], files: [file("recent.txt")] };
  let index = 0, dirty = true, tree;
  const sameDeps = (a, b) => a && b && a.length === b.length && a.every((value, i) => Object.is(value, b[i]));
  const react = {
    useState(initial) {
      const slot = index++;
      if (!hooks[slot]) hooks[slot] = { value: typeof initial === "function" ? initial() : initial };
      return [hooks[slot].value, next => { const value = typeof next === "function" ? next(hooks[slot].value) : next; if (!Object.is(value, hooks[slot].value)) { hooks[slot].value = value; dirty = true; } }];
    },
    useRef(initial) { const slot = index++; if (!hooks[slot]) hooks[slot] = { current: initial }; return hooks[slot]; },
    useCallback(callback, deps) { const slot = index++; if (!sameDeps(hooks[slot]?.deps, deps)) hooks[slot] = { deps, callback }; return hooks[slot].callback; },
    useEffect(effect, deps) {
      const slot = index++;
      if (!sameDeps(hooks[slot]?.deps, deps)) {
        const previous = hooks[slot]; hooks[slot] = { deps };
        effects.push(() => { previous?.cleanup?.(); hooks[slot].cleanup = effect(); });
      }
    },
  };
  async function api(url, init = {}) {
    requests.push({ url, init });
    const response = intercept(url, init, { deleted, library });
    if (response !== undefined) return response;
    if (url === "/api/auth/me") return { user: { email: "test@example.invalid", is_admin: false } };
    if (url === "/api/folders/root") return root;
    if (url.startsWith("/api/library?")) {
      const query = new URL(url, "http://test.invalid").searchParams.get("q");
      return query ? { ...library, folders: query === "Folder A" && !deleted.has("A") ? [a] : [], files: query === "new" ? [file("new-match.txt")] : [] } : library;
    }
    if (url.startsWith("/api/folders?")) {
      const id = new URL(url, "http://test.invalid").searchParams.get("parentId");
      if (deleted.has(id)) throw new ApiError("Parent folder not found", 404);
      return { path: id === "root" ? [root] : id === "A" ? [root, a] : [root, a, b], folders: id === "root" ? deleted.has("A") ? [] : [a] : id === "A" ? [b] : [], files: [file(`${id}.txt`)] };
    }
    if (url === "/api/trash") return { folders: deleted.has("A") ? [a] : [], files: [] };
    if (url === "/api/folders/A" && init.method === "DELETE") { deleted.add("A"); return {}; }
    if (init.method) return {};
    throw new Error(`Unmocked request ${url}`);
  }
  class Upload {
    constructor() { this.upload = {}; this.status = 200; }
    open() {} setRequestHeader() {}
    send(body) { this.body = body; uploads.push(this); }
  }
  class UploadBody { values = new Map(); set(name, value) { this.values.set(name, value); } }
  const router = { push() {}, refresh() {} };
  const Drive = loadModule("app/ui/drive.tsx", {
    react, "react/jsx-runtime": { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }), Fragment: "fragment" },
    "next/link": () => null, "next/navigation": { useRouter: () => router }, "lucide-react": new Proxy({}, { get: () => () => null }),
    "@/app/ui/theme-toggle": () => null, "@/app/lib/client-api": { api, ApiError, csrfToken: () => "test", formatBytes: String },
    "@/app/lib/file-presentation": loadModule("app/lib/file-presentation.ts", {}),
  }, { FormData: UploadBody, XMLHttpRequest: Upload }).default;
  function render() { index = 0; dirty = false; tree = Drive(); for (const effect of effects.splice(0)) effect(); }
  async function flush() {
    for (let i = 0; i < 30; i++) {
      await setImmediate();
      if (dirty) render();
      else { await new Promise(resolve => setTimeout(resolve, 0)); if (!dirty) return; }
    }
    throw new Error("Component did not settle");
  }
  function find(predicate, within = tree) { const found = nodes(within).find(predicate); assert.ok(found, "Rendered control was not found"); return found; }
  function button(name, within = tree) { return find(node => node.type === "button" && text(node).trim() === name, within); }
  const harness = {
    requests, uploads, deleted, flush,
    async mount() { render(); await flush(); },
    async click(name, within) { button(name, within).props.onClick(); await flush(); },
    async confirm(name) { await harness.click(name, find(node => node.props?.role === "dialog")); },
    async search(value) { find(node => node.type === "input" && node.props["aria-label"] === "Search files").props.onChange({ target: { value } }); await flush(); },
    async upload() { find(node => node.type === "input" && node.props.type === "file").props.onChange({ target: { files: [{ name: "uploaded.txt" }] } }); await flush(); },
    async finishUpload() { uploads.at(-1).onload(); await flush(); },
    async refresh() { find(node => node.type === "button" && node.props.title === "Refresh").props.onClick(); await flush(); },
    async action(item, name) { const row = find(node => node.props?.className === "file-row" && nodes(node).some(child => child.props?.className === "file-name" && text(child) === item)); await harness.click(name, row); },
    rows() { return nodes(tree).filter(node => node.props?.className === "file-name").map(text); },
    path() { return text(nodes(tree).find(node => node.props?.className === "breadcrumbs")); },
    startClick(name) { button(name).props.onClick(); },
    error() { return nodes(tree).filter(node => node.props?.role === "alert").map(text).join(" "); },
  };
  return harness;
}

test("upload completion refreshes the displayed folder after navigation and keeps its original upload destination", async () => {
  const drive = driveHarness();
  await drive.mount(); await drive.click("Folder A"); await drive.upload();
  await drive.click("Folder B");
  assert.deepEqual(drive.rows(), ["B.txt"]);
  await drive.finishUpload();
  assert.deepEqual(drive.rows(), ["B.txt"]);
  assert.ok(drive.path().endsWith("Folder B"));
  assert.equal(drive.uploads[0].body.values.get("folderId"), "A");
});

test("failed folder navigation never displays the previous folder rows or breadcrumb", async () => {
  const response = deferred();
  const drive = driveHarness(url => url.includes("parentId=B") ? response.promise : undefined);
  await drive.mount(); await drive.click("Folder A");
  drive.startClick("Folder B"); await drive.flush();
  assert.equal(drive.path().includes("Folder A"), false);
  assert.deepEqual(drive.rows(), []);
  response.reject(new ApiError("Folder hierarchy conflict", 409)); await drive.flush();
  assert.deepEqual(drive.rows(), []); assert.equal(drive.path().includes("Folder A"), false);
  assert.match(drive.error(), /Folder hierarchy conflict/);
});

test("failed search and Trash loads never reuse a previous navigation result", async () => {
  let rejectSearch = false, rejectTrash = false;
  const drive = driveHarness(url => rejectSearch && url === "/api/library?q=denied" ? Promise.reject(new ApiError("Forbidden", 403)) : rejectTrash && url === "/api/trash" ? Promise.reject(new ApiError("Trash unavailable", 500)) : undefined);
  await drive.mount(); await drive.search("new"); assert.deepEqual(drive.rows(), ["new-match.txt"]);
  rejectSearch = true; await drive.search("denied"); assert.deepEqual(drive.rows(), []);
  drive.deleted.add("A"); await drive.click("Trash"); assert.deepEqual(drive.rows(), ["Folder A"]);
  await drive.click("Recent"); rejectTrash = true; await drive.click("Trash"); assert.deepEqual(drive.rows(), []);
});

test("mutation completion refreshes current navigation instead of its captured folder", async () => {
  const pending = deferred();
  const drive = driveHarness((url, init) => init.method === "PATCH" ? pending.promise : undefined);
  await drive.mount(); await drive.click("Folder A");
  await drive.action("A.txt", "Rename"); await drive.click("Save");
  await drive.click("Folder B"); pending.resolve({}); await drive.flush();
  assert.deepEqual(drive.rows(), ["B.txt"]);
  assert.ok(drive.path().endsWith("Folder B"));
});

test("upload completion respects the latest search and view", async () => {
  const drive = driveHarness();
  await drive.mount(); await drive.upload(); await drive.search("new"); await drive.finishUpload();
  assert.deepEqual(drive.rows(), ["new-match.txt"]);
  await drive.upload(); drive.deleted.add("A"); await drive.click("Trash"); await drive.finishUpload();
  assert.deepEqual(drive.rows(), ["Folder A"]);
});

test("Trash and Recent load independently of a previously deleted folder and My files selects root", async () => {
  const drive = driveHarness();
  await drive.mount(); await drive.click("Folder A"); drive.deleted.add("A");
  const start = drive.requests.length;
  await drive.click("Trash"); assert.deepEqual(drive.rows(), ["Folder A"]);
  await drive.click("Recent"); assert.deepEqual(drive.rows(), ["recent.txt"]);
  assert.equal(drive.requests.slice(start).some(({ url }) => url.startsWith("/api/folders?")), false);
  await drive.click("My files"); assert.equal(drive.path(), "My files");
  assert.deepEqual(drive.rows(), ["root.txt"]);
});

test("a current folder 404 recovers to root while unrelated HTTP failures stay visible", async () => {
  let forbidden = false;
  const drive = driveHarness(url => forbidden && url.includes("parentId=A") ? Promise.reject(new ApiError("Forbidden", 403)) : undefined);
  await drive.mount(); await drive.click("Folder A");
  forbidden = true; await drive.refresh(); assert.match(drive.error(), /Forbidden/); assert.ok(drive.path().endsWith("Folder A"));
  forbidden = false; drive.deleted.add("A"); await drive.refresh();
  assert.equal(drive.path(), "My files"); assert.equal(drive.error(), "");
});

test("deleting the current folder from global search returns to usable root navigation", async () => {
  const drive = driveHarness();
  await drive.mount(); await drive.click("Folder A"); await drive.search("Folder A");
  await drive.action("Folder A", "Move to trash"); await drive.confirm("Move to trash");
  assert.equal(drive.path(), "My files"); assert.deepEqual(drive.rows(), ["root.txt"]);
  await drive.click("Trash"); assert.deepEqual(drive.rows(), ["Folder A"]);
});

test("a quota/library failure does not discard a successful Trash response", async () => {
  let failLibrary = false;
  const drive = driveHarness(url => failLibrary && url.startsWith("/api/library?") ? Promise.reject(new ApiError("Quota unavailable", 500)) : undefined);
  await drive.mount(); drive.deleted.add("A"); failLibrary = true; await drive.click("Trash");
  assert.deepEqual(drive.rows(), ["Folder A"]); assert.match(drive.error(), /Quota unavailable/);
});

test("client API errors retain HTTP status for targeted folder recovery", async () => {
  const client = loadModule("app/lib/client-api.ts", {}, { fetch: async () => Response.json({ error: "Parent folder not found" }, { status: 404 }) });
  await assert.rejects(client.api("/api/folders?parentId=missing"), error => error.status === 404 && error.message === "Parent folder not found");
});

test("out-of-order search results and old folder errors cannot overwrite later navigation", async () => {
  const searchResponse = deferred(), folderResponse = deferred();
  let delayFolder = false;
  const drive = driveHarness(url => url === "/api/library?q=slow" ? searchResponse.promise : delayFolder && url.includes("parentId=A") ? folderResponse.promise : undefined);
  await drive.mount(); await drive.click("Folder A"); await drive.search("slow"); await drive.search("new");
  searchResponse.resolve({ quota: { allocated_bytes: "1000", used_bytes: "0" }, folders: [], files: [{ id: "old", name: "old-result.txt", size: 1 }] });
  await drive.flush(); assert.deepEqual(drive.rows(), ["new-match.txt"]);
  await drive.search(""); delayFolder = true; await drive.refresh(); await drive.click("Recent");
  folderResponse.reject(new ApiError("Parent folder not found", 404)); await drive.flush();
  assert.deepEqual(drive.rows(), ["recent.txt"]); assert.equal(drive.path(), ""); assert.equal(drive.error(), "");
});

test("a failed upload remains visible after its background refresh", async () => {
  const drive = driveHarness();
  await drive.mount(); await drive.upload();
  drive.uploads.at(-1).status = 500;
  drive.uploads.at(-1).responseText = JSON.stringify({ error: "Storage unavailable" });
  await drive.finishUpload();
  assert.match(drive.error(), /0 uploaded\. Storage unavailable/);
});
