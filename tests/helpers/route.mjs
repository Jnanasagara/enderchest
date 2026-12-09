import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import vm from "node:vm";
import ts from "typescript";

const require = createRequire(import.meta.url);

// Only request-scoped auth or explicit fault injection is replaced. SQL and
// application helpers run normally against the isolated database.
export function loadRoute(file, dependencies, globals = {}) {
  const source = ts.transpileModule(readFileSync(file, "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
  const exports = {};
  vm.runInNewContext(source, {
    exports, Request, Response, Buffer, TextDecoder, URL, AbortSignal, console, process, ...globals,
    require(name) { return Object.hasOwn(dependencies, name) ? dependencies[name] : require(name); },
  }, { filename: file });
  return exports;
}
