import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";

test("Linux setup stops before Compose when Docker cannot mount saved storage", {
  skip: process.platform === "win32" ? "Requires native Linux filesystem paths" : false,
}, async () => {
  await mkdir("backups", { recursive: true });
  const root = await mkdtemp(path.resolve("backups", "storage-mount-test-"));
  const storage = path.join(root, "storage");
  try {
    await mkdir(path.join(root, "docker"));
    await mkdir(path.join(root, "bin"));
    await mkdir(path.join(storage, "objects"), { recursive: true });
    await copyFile("setup.sh", path.join(root, "setup.sh"));
    await writeFile(path.join(root, "docker/.env"), "ENDER_SETUP_VERSION=1\n");
    await writeFile(path.join(root, "docker/.setup-storage-path"), storage);
    await writeFile(path.join(root, "bin/docker"), `#!/usr/bin/env bash
if [[ "$1 $2" == "compose version" ]]; then exit 0; fi
if [[ "$1" == "info" ]]; then printf 'Docker Desktop\\n'; exit 0; fi
if [[ "$1" == "run" ]]; then printf 'invalid mount config: bind source path does not exist\\n' >&2; exit 1; fi
printf 'Unexpected Docker command: %s\\n' "$*" >&2
exit 9
`);
    await chmod(path.join(root, "bin/docker"), 0o755);
    const result = spawnSync("bash", [path.join(root, "setup.sh")], {
      cwd: root,
      env: { ...process.env, PATH: `${path.join(root, "bin")}:/usr/bin:/bin` },
      encoding: "utf8",
    });
    assert.equal(result.status, 1, result.error?.message ?? result.stderr);
    assert.match(result.stderr, /Settings > Resources > File Sharing/);
    assert.match(result.stderr, /same extracted folder/);
    assert.match(result.stderr, /invalid mount config/);
    assert.equal(await readFile(path.join(root, "docker/.env"), "utf8"), "ENDER_SETUP_VERSION=1\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
