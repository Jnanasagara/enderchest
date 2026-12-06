import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import test from "node:test";
import { build } from "esbuild";
import { chromium } from "playwright-core";

const browserPath = [process.env.CHROME_PATH, chromium.executablePath(), "/opt/brave.com/brave/brave", "/usr/bin/google-chrome", "/usr/bin/chromium"].find(path => path && existsSync(path));

async function fixture(t) {
  const script = (await build({
    stdin: { contents: 'import {createRoot} from "react-dom/client"; import Drive from "./app/ui/drive"; createRoot(document.getElementById("root")).render(<Drive/>);', resolveDir: process.cwd(), loader: "tsx" },
    bundle: true, write: false, jsx: "automatic", alias: { "@": process.cwd() },
    define: { "process.env.NODE_ENV": '"production"' },
    plugins: [{ name: "test-router", setup(builder) {
      builder.onResolve({ filter: /^next\/(link|navigation)$/ }, args => ({ path: args.path, namespace: "test-router" }));
      builder.onLoad({ filter: /.*/, namespace: "test-router" }, args => ({ loader: "js", resolveDir: process.cwd(), contents: args.path.endsWith("link")
        ? 'import {createElement} from "react"; export default function Link({href,children,...props}) { return createElement("a",{...props,href},children); }'
        : 'const router={push(){},refresh(){}};export const useRouter=()=>router;' }));
    } }],
  })).outputFiles[0].contents;
  const root = { id: "root", name: "My files" };
  const file = { id: "note", name: "Notes.txt", size: 100, mimeType: "text/plain" };
  const library = { quota: { used_bytes: "100", allocated_bytes: "1024" }, folders: [], files: [file] };
  const css = (await readFile("app/globals.css", "utf8")).replace('@import "tailwindcss";', "");
  const server = createServer(async (req, res) => {
    if (req.url === "/fixture.js") { res.setHeader("content-type", "text/javascript"); res.end(script); }
    else if (req.url === "/fixture.css") { res.setHeader("content-type", "text/css"); res.end(css); }
    else if (req.url === "/fonts/overpass-latin.woff2") { res.setHeader("content-type", "font/woff2"); res.end(await readFile("public/fonts/overpass-latin.woff2")); }
    else if (req.url === "/enderchest-mark.png") { res.setHeader("content-type", "image/png"); res.end(await readFile("public/enderchest-mark.png")); }
    else if (req.url.startsWith("/api/")) {
      res.setHeader("content-type", "application/json");
      const response = req.url === "/api/auth/me" ? { user: { email: "fixture@example.invalid", is_admin: false } }
        : req.url === "/api/folders/root" ? root : req.url.startsWith("/api/library?") ? library
          : { path: [root], folders: [], files: [file] };
      res.end(JSON.stringify(response));
    } else { res.setHeader("content-type", "text/html"); res.end('<!doctype html><html><head><link rel="stylesheet" href="/fixture.css"></head><body><div id="root" style="display:contents"></div><script src="/fixture.js"></script></body></html>'); }
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const browser = await chromium.launch({ executablePath: browserPath, headless: true, args: ["--no-sandbox", "--disable-dev-shm-usage"] });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto("http://127.0.0.1:" + server.address().port);
  await page.getByRole("button", { name: "Notes.txt", exact: true }).waitFor();
  return page;
}

test("closing a create-folder dialog returns keyboard focus to New folder", { skip: !browserPath }, async t => {
  const page = await fixture(t);
  const opener = page.getByRole("button", { name: "New folder", exact: true });
  await opener.focus(); await page.keyboard.press("Enter");
  await page.getByRole("textbox", { name: "Name", exact: true }).waitFor();
  await page.keyboard.press("Escape");
  await page.getByRole("dialog").waitFor({ state: "detached" });
  assert.equal(await opener.evaluate(element => document.activeElement === element), true);
});

test("closing rename returns focus to the visible file-actions control", { skip: !browserPath }, async t => {
  const page = await fixture(t);
  const actions = page.getByLabel("Actions for Notes.txt", { exact: true });
  await actions.focus(); await page.keyboard.press("Enter");
  await page.getByRole("button", { name: "Rename", exact: true }).focus(); await page.keyboard.press("Enter");
  await page.getByRole("textbox", { name: "Name", exact: true }).waitFor();
  await page.keyboard.press("Escape");
  await page.getByRole("dialog").waitFor({ state: "detached" });
  assert.equal(await actions.evaluate(element => document.activeElement === element), true);
  assert.equal(await page.locator(".item-menu[open]").count(), 0);
});
