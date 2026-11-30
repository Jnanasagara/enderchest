import { createHash } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const version = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).version;
const name = `EnderChest-${version}`;
const outputIndex = process.argv.indexOf("--output");
if (outputIndex < 0 || !process.argv[outputIndex + 1]) throw new Error("Explicit --output directory is required; published downloads are never overwritten");
const destination = path.resolve(process.argv[outputIndex + 1]);
if (destination === path.join(root, "site", "downloads")) throw new Error("Use a temporary release output directory");
const stage = mkdtempSync(path.join(os.tmpdir(), "enderchest-release-"));
const packageRoot = path.join(stage, name);
const files = [".dockerignore", "Dockerfile", "Setup-EnderChest.cmd", "Publish-EnderChest.cmd", "setup.sh", "publish.sh", "package.json", "package-lock.json", "next.config.ts", "tsconfig.json", "postcss.config.mjs", "tailwind.config.ts", "eslint.config.mjs", "global.d.ts", "readme.md"];
const directories = ["app", "docker", "docs", "migrations", "public", "scripts", "tests", "updater"];

function allowed(source) {
  const relative = path.relative(root, source).replaceAll("\\", "/");
  const base = path.basename(source);
  if (lstatSync(source).isSymbolicLink()) return false;
  if (/\.(?:pem|key|p12|pfx)$/i.test(base) || /(?:private[-_]?key|gateway[-_]?secret)/i.test(base)) return false;
  if (["objects", "journal", "status", "requests", "selection", "controller.json", "registration.json", "selection.json", "gateway-state.json"].includes(base)) return false;
  if ((base === "objects" || /^enderchest-\d{8}T\d{6}Z$/.test(base)) && lstatSync(source).isDirectory()) return false;
  if (base.startsWith(".env") || base.endsWith(".env") || base === ".setup-storage-path" || base.endsWith(".pending")) return false;
  if (["docker/bootstrap-release.json", "docker/bootstrap-worker-image"].includes(relative)) return false;
  if (relative.startsWith("scripts/generate-site-art")) return false;
  if (base === "node_modules" || base === ".next" || base === "backups" || base === ".managed" || base === ".bootstrap-layout.json") return false;
  return true;
}

function run(command, args, cwd = root) {
  const result = spawnSync(command, args, { cwd, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} failed with exit code ${result.status}`);
}

try {
  mkdirSync(packageRoot, { recursive: true });
  for (const file of files) {
    if (!existsSync(path.join(root, file))) throw new Error(`Required release file is missing: ${file}`);
    if (lstatSync(path.join(root, file)).isSymbolicLink()) throw new Error(`Release root file may not be a symlink: ${file}`);
    cpSync(path.join(root, file), path.join(packageRoot, file));
  }
  for (const directory of directories) {
    cpSync(path.join(root, directory), path.join(packageRoot, directory), { recursive: true, filter: allowed });
  }
  const bootstrapIndex = process.argv.indexOf("--bootstrap-assets");
  if (bootstrapIndex >= 0) {
    const { validateBootstrapRelease } = await import("./bootstrap-policy.mjs");
    const assets = process.argv[bootstrapIndex + 1];
    if (!assets) throw new Error("Missing bootstrap asset directory");
    const descriptor = validateBootstrapRelease(JSON.parse(readFileSync(path.join(assets, "bootstrap-release.json"), "utf8")));
    const pin = readFileSync(path.join(assets, "bootstrap-worker-image"), "utf8");
    if (descriptor.version !== version || pin !== descriptor.worker + "\n") throw new Error("Bootstrap version or worker pin mismatch");
    for (const file of ["bootstrap-release.json", "bootstrap-worker-image"]) cpSync(path.join(assets, file), path.join(packageRoot, "docker", file));
  }
  mkdirSync(path.join(packageRoot, "backups"));
  mkdirSync(destination, { recursive: true });
  const tarball = path.join(destination, `${name}.tar.gz`);
  const zipfile = path.join(destination, `${name}.zip`);
  run("tar", ["-czf", tarball, name], stage);
  if (process.platform === "win32") {
    const literal = value => value.replaceAll("'", "''");
    run("powershell", ["-NoProfile", "-Command", `Compress-Archive -LiteralPath '${literal(packageRoot)}' -DestinationPath '${literal(zipfile)}' -Force`]);
  } else {
    run("zip", ["-q", "-r", zipfile, name], stage);
  }
  const hashes = [tarball, zipfile].map(file => `${createHash("sha256").update(readFileSync(file)).digest("hex")}  ${path.basename(file)}`).join("\n") + "\n";
  writeFileSync(path.join(destination, "SHA256SUMS.txt"), hashes);
  const contents = readdirSync(packageRoot).sort();
  console.log(`Built ${name}: ${contents.join(", ")}`);
  console.log(hashes.trim());
} finally {
  const resolved = path.resolve(stage);
  if (resolved.startsWith(path.resolve(os.tmpdir()) + path.sep) && path.basename(resolved).startsWith("enderchest-release-")) {
    rmSync(resolved, { recursive: true, force: true });
  }
}
