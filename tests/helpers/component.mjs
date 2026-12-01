import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import { setImmediate } from "node:timers/promises";

export function nodes(node) { return Array.isArray(node) ? node.flatMap(nodes) : !node || typeof node !== "object" ? [] : [node, ...nodes(node.props?.children)]; }
export function label(node) { return Array.isArray(node) ? node.map(label).join("") : node && typeof node === "object" ? label(node.props?.children) : typeof node === "boolean" || node == null ? "" : String(node); }

export function component(file, request, props = {}) {
  const slots = []; let index = 0, tree;
  const react = {
    useState(initial) { const i = index++; if (!(i in slots)) slots[i] = initial; return [slots[i], next => { slots[i] = typeof next === "function" ? next(slots[i]) : next; }]; },
    useRef(initial) { const i = index++; return slots[i] ??= { current: initial }; },
    useMemo(callback) { return callback(); }, useCallback(callback) { return callback; }, useEffect() {},
  };
  const router = { paths: [], push(path) { this.paths.push(path); }, refresh() {} };
  const jsx = { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }), Fragment: "fragment" };
  const stubs = { react, "react/jsx-runtime": jsx, "next/link": () => null, "next/navigation": { useRouter: () => router },
    "lucide-react": new Proxy({}, { get: () => () => null }), "@/app/lib/client-api": { api: request, formatBytes: String },
    "@/app/lib/public-url": { invitationUrl: () => "" }, "@/app/ui/theme-toggle": () => null,
    "./host-dashboard": () => null, "./updates-dashboard": () => null };
  const exports = {};
  vm.runInNewContext(ts.transpileModule(readFileSync(file, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true } }).outputText,
    { exports, require(name) { if (!(name in stubs)) throw new Error(name); return stubs[name]; }, setTimeout, clearTimeout, console });
  const render = () => { index = 0; tree = exports.default(props); return tree; };
  render();
  return { router, render, all: () => nodes(tree), button(name) { const item = nodes(tree).find(n => n.type === "button" && (label(n).trim() === name || n.props.title === name)); assertNode(item, name); return item; },
    async settle() { for (let i = 0; i < 4; i++) await setImmediate(); render(); } };
}
function assertNode(node, name) { if (!node) throw new Error(`Missing button ${name}`); }
