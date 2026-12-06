import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { setImmediate } from "node:timers/promises";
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

export function deferred() {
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

export function driveHarness(intercept = () => undefined) {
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
    requests, uploads, deleted, flush, controls() { return nodes(tree).filter(node => node.type === "button").map(node => ({ name: text(node).trim(), disabled: Boolean(node.props.disabled) })); }, content() { return text(tree); },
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
