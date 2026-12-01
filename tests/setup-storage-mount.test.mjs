import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { createServer } from "node:net";
import { renderSetupEnv } from "../scripts/setup-wizard-core.mjs";

const identity = "a97e85fd50a3496380eed51d191dcc82";
const linuxComposeMock = `
if [[ "$*" == *"config --format json"* ]]; then
  node -e 'const fs=require("node:fs"),p=require("node:path"),root=process.cwd();const record=["effective-storage","docker/.setup-storage-path.pending","docker/.setup-storage-path"].find(f=>fs.existsSync(p.join(root,f)));const source=p.join(fs.readFileSync(p.join(root,record),"utf8").trim(),"objects").replaceAll("$","$$");const alternate=p.join(root,"different-app-storage");process.stdout.write(JSON.stringify({volumes:{enderchest_postgres_data:{name:"docker_enderchest_postgres_data"}},services:{garage:{volumes:[{type:"bind",source,target:"/var/lib/garage/data"}]},app:{volumes:[{type:"bind",source:fs.existsSync(alternate)?fs.readFileSync(alternate,"utf8").trim():source,target:"/status/storage"}]}}}));'
  exit $?
fi
if [[ "$1 $2 $3 $4 $5" == "run --rm -i node:22-bookworm node" ]]; then shift 5; exec node "$@"; fi
`;

async function linuxFixture(prefix = "setup-state-test-") {
  const listener=createServer();
  await new Promise(resolve=>listener.listen(0,"127.0.0.1",resolve));
  const fixturePort=listener.address().port;
  await new Promise(resolve=>listener.close(resolve));
  await mkdir("backups", { recursive: true });
  const root = await mkdtemp(path.resolve("backups", prefix));
  await mkdir(path.join(root, "docker"));
  await mkdir(path.join(root, "bin"));
  await mkdir(path.join(root, "scripts"));
  await copyFile("scripts/guided-environment.sh", path.join(root, "scripts/guided-environment.sh"));
  for (const file of ["setup.sh", "publish.sh"]) await copyFile(file, path.join(root, file));
  await copyFile("docker/garage.toml", path.join(root, "docker/garage.toml"));
  await writeFile(path.join(root,"setup.sh"),(await readFile(path.join(root,"setup.sh"),"utf8")).replace("port_available 3000",`port_available ${fixturePort}`));
  await writeFile(path.join(root, "bin/docker"), `#!/usr/bin/env bash
printf '%s\\n' "$*" >> docker-calls
${linuxComposeMock}
if [[ "$*" == *scripts/publish-config.mjs* ]]; then printf 'PUBLIC_MODE=provider\\n' > docker/.env.public; fi
exit 0
`);
  await chmod(path.join(root, "bin/docker"), 0o755);
  return { root, run: (script = "setup.sh", args = [], input) => spawnSync("bash", [path.join(root, script), ...args], { input, encoding: "utf8", env: { ...process.env, PATH: `${path.join(root, "bin")}:${path.dirname(process.execPath)}:/usr/bin:/bin` } }) };
}

async function windowsFixture(prefix = "setup-recovery-test-") {
  await mkdir("tmp", { recursive: true });
  const root = await mkdtemp(path.resolve("tmp", prefix));
  await mkdir(path.join(root, "scripts"));
  await mkdir(path.join(root, "docker"));
  await copyFile("scripts/guided-environment.ps1", path.join(root, "scripts/guided-environment.ps1"));
  await copyFile("scripts/setup-windows.ps1", path.join(root, "scripts/setup-windows.ps1"));
  await copyFile("scripts/publish-windows.ps1", path.join(root, "scripts/publish-windows.ps1"));
  await copyFile("docker/garage.toml", path.join(root, "docker/garage.toml"));
  const wrapper = path.join(root, "wrapper.ps1");
  await writeFile(wrapper, `
param([switch]$AdoptStorage, [switch]$EditPending, [switch]$Publish)
function global:docker {
  $global:LASTEXITCODE = 0
  Add-Content -LiteralPath (Join-Path $env:TEST_SETUP_ROOT 'docker-calls') -Value ($args -join ' ') -Encoding UTF8
  if ($args -contains 'config' -and $args -contains '--format') {
    if ($env:TEST_REAL_DOCKER) { & $env:TEST_REAL_DOCKER @args; return }
    $record = if (Test-Path (Join-Path $env:TEST_SETUP_ROOT 'effective-storage')) { 'effective-storage' } elseif (Test-Path (Join-Path $env:TEST_SETUP_ROOT 'docker/.setup-storage-path.pending')) { 'docker/.setup-storage-path.pending' } else { 'docker/.setup-storage-path' }
    $storage = [IO.File]::ReadAllText((Join-Path $env:TEST_SETUP_ROOT $record)).Trim()
    $source = Join-Path $storage 'objects'
    return @{ volumes = @{ enderchest_postgres_data = @{ name = 'docker_enderchest_postgres_data' } }; services = @{ garage = @{ volumes = @(@{ type = 'bind'; source = $source; target = '/var/lib/garage/data' }) }; app = @{ volumes = @(@{ type = 'bind'; source = $source; target = '/status/storage' }) } } } | ConvertTo-Json -Depth 8
  }
  if ($env:TEST_REAL_DOCKER -and $args[0] -eq 'run' -and $args -contains '--volume') { & $env:TEST_REAL_DOCKER @args; return }
  if ($args -contains 'scripts/publish-config.mjs') { [IO.File]::WriteAllText((Join-Path $env:TEST_SETUP_ROOT 'docker/.env.public'), "PUBLIC_MODE=provider") }
}

function global:Start-Process { }
function global:Start-Job {
  param($ScriptBlock, $ArgumentList)
  Add-Content -LiteralPath (Join-Path $env:TEST_SETUP_ROOT 'wizard-calls') -Value ($ArgumentList -join '|')
  Copy-Item -LiteralPath (Join-Path $env:TEST_SETUP_ROOT 'corrected.env') -Destination (Join-Path $env:TEST_SETUP_ROOT 'docker/.env.pending')
  Set-Content -LiteralPath (Join-Path $env:TEST_SETUP_ROOT 'docker/.setup-storage-path.pending') -Value (Join-Path $env:TEST_SETUP_ROOT 'corrected-storage') -NoNewline
  return [pscustomobject]@{ State = 'Running' }
}
function global:Invoke-WebRequest { return [pscustomobject]@{ StatusCode = 200 } }
function global:Wait-Job { param($Job); $Job.State = 'Completed' }
function global:Receive-Job { }
function global:Remove-Job { }
function global:Read-Host { param($Prompt); if ($Prompt -like 'Choose*') { return '2' }; return 'https://files.example.invalid' }
if ($Publish) { & (Join-Path $env:TEST_SETUP_ROOT 'scripts/publish-windows.ps1') }
else { & (Join-Path $env:TEST_SETUP_ROOT 'scripts/setup-windows.ps1') -AdoptStorage:$AdoptStorage -EditPending:$EditPending }
`);
  const invoke = (env, args) => spawnSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", wrapper, ...args], { encoding: "utf8", env: { ...process.env, TEST_SETUP_ROOT: root, ...env } });
  return { root, run: (...args) => invoke({}, args), realRun: (...args) => invoke({ TEST_REAL_DOCKER: spawnSync("where.exe", ["docker"], { encoding: "utf8" }).stdout.trim().split(/\r?\n/).find(file => file.toLowerCase().endsWith(".exe")) }, args) };
}

test("Windows invalid pending mount can reopen correction automatically or explicitly without resetting credentials", { skip: process.platform !== "win32" }, async () => {
  for (const edit of [false, true]) {
    const { root, run } = await windowsFixture();
    try {
      const config = "ENDER_SETUP_VERSION=1\nPOSTGRES_PASSWORD=unchanged-secret\n";
      await writeFile(path.join(root, "docker/.env.pending"), config);
      await writeFile(path.join(root, "docker/.setup-storage-path.pending"), "D:/bad?folder");
      await writeFile(path.join(root, "corrected.env"), config);
      const result = run(...(edit ? ["-EditPending"] : []));
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.match(await readFile(path.join(root, "wizard-calls"), "utf8"), /True/);
      assert.equal(await readFile(path.join(root, "docker/.env"), "utf8"), config);
    } finally { await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
  }
});

test("Windows guided Compose clears inherited infrastructure settings for validation and startup", { skip: process.platform !== "win32" }, async () => {
  const { root, run } = await windowsFixture();
  try {
    const storage = path.join(root, "storage");
    const config = "ENDER_SETUP_VERSION=1\nPOSTGRES_PASSWORD=unchanged-secret\n";
    await writeFile(path.join(root, "docker/.env.pending"), config);
    await writeFile(path.join(root, "docker/.setup-storage-path.pending"), storage);
    const wrapper = path.join(root, "wrapper.ps1");
    await writeFile(wrapper, (await readFile(wrapper, "utf8")).replace("$global:LASTEXITCODE = 0", `
  if ($args -contains 'config' -or $args -contains 'up') {
    if ($env:S3_ENDPOINT -or $env:S3_PUBLIC_ENDPOINT -or $env:POSTGRES_DB -or $env:MAINTENANCE_TOKEN) { throw 'Inherited infrastructure value reached Compose' }
    if ($env:ENDER_BACKUP_ROOT -ne 'custom-backup' -or $env:DEFAULT_QUOTA_BYTES -ne '123') { throw 'Supported custom settings were lost' }
  }
  $global:LASTEXITCODE = 0`));
    const saved = {};
    for (const [key, value] of Object.entries({ S3_ENDPOINT: "http://wrong.invalid", S3_PUBLIC_ENDPOINT: "https://wrong.invalid", POSTGRES_DB: "wrong", MAINTENANCE_TOKEN: "wrong", ENDER_BACKUP_ROOT: "custom-backup", DEFAULT_QUOTA_BYTES: "123" })) { saved[key] = process.env[key]; process.env[key] = value; }
    let result;
    try { result = run(); } finally { for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } }
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(await readFile(path.join(root, "docker-calls"), "utf8"), / up /);
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
});

test("Windows fresh setup rejects an existing effective custom-project volume before promoting credentials", { skip: process.platform !== "win32" }, async () => {
  const { root, run } = await windowsFixture();
  try {
    const config = "ENDER_SETUP_VERSION=1\nPOSTGRES_PASSWORD=unchanged-secret\n";
    await writeFile(path.join(root, "docker/.env.pending"), config);
    await writeFile(path.join(root, "docker/.setup-storage-path.pending"), path.join(root, "storage"));
    const wrapper = path.join(root, "wrapper.ps1");
    let source = await readFile(wrapper, "utf8");
    source = source.replace("$global:LASTEXITCODE = 0", "$global:LASTEXITCODE = 0\n  if ($args[0] -eq 'volume' -and $args[1] -eq 'ls') { return 'audit-custom_enderchest_postgres_data' }");
    source = source.replace("return @{ volumes = @{ enderchest_postgres_data = @{ name = 'docker_enderchest_postgres_data' } }; services =", "return @{ name = 'audit-custom'; volumes = @{ enderchest_postgres_data = @{ name = 'audit-custom_enderchest_postgres_data' } }; services =");
    await writeFile(wrapper, source);
    const result = run();
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /existing[\s\S]*volume/i);
    assert.doesNotMatch(await readFile(path.join(root, "docker-calls"), "utf8"), / up /);
    assert.equal(await readFile(path.join(root, "docker/.env.pending"), "utf8"), config);
    await assert.rejects(readFile(path.join(root, "docker/.env")));
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
});

test("Linux fresh setup stops when Docker container or volume discovery fails", { skip: process.platform === "win32" }, async () => {
  for (const operation of ["ps -a", "volume ls"]) {
    const { root, run } = await linuxFixture();
    try {
      const config = "ENDER_SETUP_VERSION=1\nPOSTGRES_PASSWORD=unchanged-secret\n";
      await writeFile(path.join(root, "docker/.env.pending"), config);
      await writeFile(path.join(root, "docker/.setup-storage-path.pending"), path.join(root, "storage"));
      const mock = path.join(root, "bin/docker");
      await writeFile(mock, (await readFile(mock, "utf8")).replace(linuxComposeMock, `if [[ "$*" == "${operation}"* ]]; then echo 'Synthetic discovery failure' >&2; exit 23; fi\n${linuxComposeMock}`));
      const result = run();
      assert.notEqual(result.status, 0, result.stdout + result.stderr);
      assert.match(result.stderr, /Cannot inspect Docker/i);
      assert.doesNotMatch(await readFile(path.join(root, "docker-calls"), "utf8"), / up /);
      assert.equal(await readFile(path.join(root, "docker/.env.pending"), "utf8"), config);
    } finally { await rm(root, { recursive: true, force: true }); }
  }
});

test("Linux fresh setup rejects the actual custom-project volume before promotion", { skip: process.platform === "win32" }, async () => {
  const { root, run } = await linuxFixture();
  try {
    const config = "ENDER_SETUP_VERSION=1\nPOSTGRES_PASSWORD=unchanged-secret\n";
    await writeFile(path.join(root, "docker/.env.pending"), config);
    await writeFile(path.join(root, "docker/.setup-storage-path.pending"), path.join(root, "storage"));
    const mock = path.join(root, "bin/docker");
    let source = await readFile(mock, "utf8");
    source = source.replace(linuxComposeMock, `if [[ "$1 $2" == "volume ls" ]]; then echo audit-custom_enderchest_postgres_data; exit 0; fi\n${linuxComposeMock}`);
    source = source.replace('JSON.stringify({volumes:{enderchest_postgres_data:{name:"docker_enderchest_postgres_data"}},services:', "JSON.stringify({volumes:{enderchest_postgres_data:{name:\"audit-custom_enderchest_postgres_data\"}},services:");
    await writeFile(mock, source);
    const result = run();
    assert.notEqual(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stderr, /existing[\s\S]*volume/i);
    assert.doesNotMatch(await readFile(path.join(root, "docker-calls"), "utf8"), / up /);
    assert.equal(await readFile(path.join(root, "docker/.env.pending"), "utf8"), config);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Linux guided setup and publishing clear infrastructure overrides while retaining custom tuning", { skip: process.platform === "win32" }, async () => {
  const { root, run } = await linuxFixture();
  const saved = {};
  try {
    const config = "ENDER_SETUP_VERSION=1\nPOSTGRES_PASSWORD=unchanged-secret\n";
    await writeFile(path.join(root, "docker/.env.pending"), config);
    const storage = path.join(root, "路,café, $files");
    await writeFile(path.join(root, "docker/.setup-storage-path.pending"), storage);
    const mock = path.join(root, "bin/docker");
    await writeFile(mock, (await readFile(mock, "utf8")).replace(linuxComposeMock, `
if [[ "$*" == *config* || "$*" == *" up "* ]]; then
  [[ -z "\${S3_ENDPOINT:-}" && -z "\${S3_PUBLIC_ENDPOINT:-}" && -z "\${POSTGRES_DB:-}" && -z "\${MAINTENANCE_TOKEN:-}" ]] || { echo 'Inherited infrastructure value reached Compose' >&2; exit 19; }
  [[ "$ENDER_BACKUP_ROOT" == custom-backup && "$DEFAULT_QUOTA_BYTES" == 123 ]] || exit 20
fi
${linuxComposeMock}`));
    for (const [key, value] of Object.entries({ S3_ENDPOINT: "http://wrong.invalid", S3_PUBLIC_ENDPOINT: "https://wrong.invalid", POSTGRES_DB: "wrong", MAINTENANCE_TOKEN: "wrong", ENDER_BACKUP_ROOT: "custom-backup", DEFAULT_QUOTA_BYTES: "123" })) { saved[key] = process.env[key]; process.env[key] = value; }
    let result = run();
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(await readFile(path.join(root, "docker/.setup-storage-path"), "utf8"), storage);
    result = run("publish.sh", ["provider"], "https://files.example.invalid\n");
    assert.equal(result.status, 0, result.stdout + result.stderr);
  } finally {
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await rm(root, { recursive: true, force: true });
  }
});

test("Windows setup reopens storage correction after rejecting an unfinished choice", { skip: process.platform !== "win32" }, async () => {
  const { root, run } = await windowsFixture();
  try {
    const storage = path.join(root, "rejected-storage");
    await mkdir(storage);
    await writeFile(path.join(storage, "keep.txt"), "user data");
    await writeFile(path.join(root, "docker/.env.pending"), "ENDER_SETUP_VERSION=1\nPOSTGRES_PASSWORD=unchanged\n");
    await writeFile(path.join(root, "docker/.setup-storage-path.pending"), storage);
    await writeFile(path.join(root, "corrected.env"), "ENDER_SETUP_VERSION=1\nPOSTGRES_PASSWORD=unchanged\n");
    const result = run();
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(await readFile(path.join(root, "wizard-calls"), "utf8"), /True/);
    assert.equal(await readFile(path.join(storage, "keep.txt"), "utf8"), "user data");
    assert.equal(await readFile(path.join(root, "docker/.env"), "utf8"), "ENDER_SETUP_VERSION=1\nPOSTGRES_PASSWORD=unchanged\n");
    assert.equal((await readFile(path.join(root, "docker/.env.storage-identity"), "utf8")).trim(), (await readFile(path.join(root, "corrected-storage/objects/.enderchest-storage-id"), "utf8")).trim());
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
});

test("Windows reconciles a stale pending sidecar and rejects a different established storage identity", { skip: process.platform !== "win32" }, async () => {
  const { root, run } = await windowsFixture();
  try {
    const storage = path.join(root, "saved-storage");
    await mkdir(path.join(storage, "objects"), { recursive: true });
    await writeFile(path.join(root, "docker/.env.pending"), "ENDER_SETUP_VERSION=1\nPOSTGRES_PASSWORD=unchanged\n");
    await writeFile(path.join(root, "docker/.setup-storage-path.pending"), storage);
    await writeFile(path.join(root, "effective-storage"), path.join(root, "other-storage"));
    let result = run();
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(await readFile(path.join(root, "docker/.setup-storage-path"), "utf8"), path.join(root, "other-storage"));
    assert.equal(await readFile(path.join(root, "docker/.env"), "utf8"), "ENDER_SETUP_VERSION=1\nPOSTGRES_PASSWORD=unchanged\n");
    await writeFile(path.join(root, "docker/.env"), "ENDER_SETUP_VERSION=1\nPOSTGRES_PASSWORD=unchanged\n");
    await writeFile(path.join(root, "docker-calls"), "");
    await writeFile(path.join(root, "docker/.setup-storage-path"), storage);
    await writeFile(path.join(root, "docker/.env.storage-identity"), identity);
    await writeFile(path.join(storage, "objects/.enderchest-storage-id"), identity);
    await writeFile(path.join(root, "docker/.env.public"), "PUBLIC_MODE=provider\n");
    result = run();
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /storage\s+identity/i);
    assert.doesNotMatch(await readFile(path.join(root, "docker-calls"), "utf8"), / up /);
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
});

test("Windows PowerShell 5.1 preserves UTF8, comma and dollar storage/installation names", { skip: process.platform !== "win32" }, async () => {
  const { root, realRun } = await windowsFixture("setup-路,café-");
  try {
    const storage = path.join(root, "दस्तावेज़, $files");
    for (const file of ["docker-compose.yml", "compose.install.yml"]) await copyFile(`docker/${file}`, path.join(root, "docker", file));
    const config = renderSetupEnv(await readFile("docker/env.example", "utf8"), { email: "synthetic@example.invalid", password: "SyntheticOnly$#1234", storageRoot: storage.replaceAll("\\", "/") });
    await writeFile(path.join(root, "docker/.env.pending"), config);
    await writeFile(path.join(root, "docker/.setup-storage-path.pending"), storage);
    let result = realRun();
    assert.equal(result.status, 0, result.stdout + result.stderr);
    result = realRun();
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const calls = await readFile(path.join(root, "docker-calls"), "utf8");
    assert.ok(calls.includes(storage.replaceAll("\\", "/")));
    assert.doesNotMatch(calls, /--mount/);
    assert.match(calls, /--volume/);
    assert.equal((await readFile(path.join(root, "docker/.setup-storage-path"), "utf8")).trim(), storage);
    assert.equal((await readFile(path.join(storage, "objects/.enderchest-storage-id"), "utf8")).trim(), (await readFile(path.join(root, "docker/.env.storage-identity"), "utf8")).trim());
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
});

test("Windows recovers interrupted pending writes and path promotion from the effective env without replacing secrets", { skip: process.platform !== "win32" }, async () => {
  for (const interruption of ["missing", "stale", "promoted"]) {
    const { root, run } = await windowsFixture();
    try {
      const storage = path.join(root, "authoritative-storage");
      const config = "ENDER_SETUP_VERSION=1\nPOSTGRES_PASSWORD=original-secret\n";
      await writeFile(path.join(root, "docker/.env.pending"), config);
      await writeFile(path.join(root, "effective-storage"), storage);
      if (interruption !== "missing") await writeFile(path.join(root, interruption === "promoted" ? "docker/.setup-storage-path" : "docker/.setup-storage-path.pending"), path.join(root, "old-storage"));
      const result = run();
      assert.equal(result.status, 0, `${interruption}: ${result.stdout}${result.stderr}`);
      assert.equal(await readFile(path.join(root, "docker/.env"), "utf8"), config);
      assert.equal(await readFile(path.join(root, "docker/.setup-storage-path"), "utf8"), storage);
      await assert.rejects(readFile(path.join(root, "wizard-calls")));
    } finally { await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
  }
});

test("Windows publishing checks guided storage even when its sidecar is missing", { skip: process.platform !== "win32" }, async () => {
  const { root, run } = await windowsFixture();
  try {
    const storage = path.join(root, "original-storage");
    await writeFile(path.join(root, "docker/.env"), "ENDER_SETUP_VERSION=1\nPOSTGRES_PASSWORD=original-secret\n");
    await writeFile(path.join(root, "effective-storage"), storage);
    await writeFile(path.join(root, "docker/.env.storage-identity"), identity);
    let result = run("-Publish");
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.doesNotMatch(await readFile(path.join(root, "docker-calls"), "utf8"), / up |publish-config.mjs/);
    await mkdir(path.join(storage, "objects"), { recursive: true });
    await writeFile(path.join(storage, "objects/.enderchest-storage-id"), identity);
    await rm(path.join(root, "docker/.setup-storage-path"), { force: true });
    result = run("-Publish");
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const up = (await readFile(path.join(root, "docker-calls"), "utf8")).split(/\r?\n/).find(line => line.includes(" up "));
    assert.match(up, /compose.install.yml/);
    assert.equal(await readFile(path.join(root, "docker/.setup-storage-path"), "utf8"), storage);
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
});

test("Windows legacy storage adoption is explicit and subsequent resume preserves its identity", { skip: process.platform !== "win32" }, async () => {
  const { root, run } = await windowsFixture();
  try {
    const storage = path.join(root, "storage");
    await mkdir(path.join(storage, "objects"), { recursive: true });
    await writeFile(path.join(storage, "objects/garage-data"), "existing bytes");
    await writeFile(path.join(root, "docker/.env"), "ENDER_SETUP_VERSION=1\nPOSTGRES_PASSWORD=unchanged\n");
    await writeFile(path.join(root, "docker/.setup-storage-path"), storage);
    let result = run();
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /AdoptStorage/);
    await assert.rejects(readFile(path.join(storage, "objects/.enderchest-storage-id")));
    result = run("-AdoptStorage");
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const saved = await readFile(path.join(root, "docker/.env.storage-identity"), "utf8");
    assert.match(saved, /^[a-f0-9]{32}$/);
    assert.equal(await readFile(path.join(storage, "objects/.enderchest-storage-id"), "utf8"), saved);
    result = run();
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(await readFile(path.join(root, "docker/.env.storage-identity"), "utf8"), saved);
    assert.equal(await readFile(path.join(storage, "objects/garage-data"), "utf8"), "existing bytes");
    assert.equal(await readFile(path.join(root, "docker/.env"), "utf8"), "ENDER_SETUP_VERSION=1\nPOSTGRES_PASSWORD=unchanged\n");
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
});

test("Windows resume refuses missing or replacement storage without creating it", { skip: process.platform !== "win32" }, async () => {
  const { root, run } = await windowsFixture();
  try {
    const storage = path.join(root, "storage");
    await writeFile(path.join(root, "docker/.env"), "ENDER_SETUP_VERSION=1\nPOSTGRES_PASSWORD=unchanged\n");
    await writeFile(path.join(root, "docker/.setup-storage-path"), storage);
    await writeFile(path.join(root, "docker/.env.storage-identity"), identity);
    let result = run();
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /storage.*missing|storage.*unavailable/i);
    await assert.rejects(readFile(path.join(storage, "objects/.enderchest-storage-id")));
    await mkdir(path.join(storage, "objects"), { recursive: true });
    result = run();
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /storage\s+identity/i);
    await writeFile(path.join(storage, "objects/.enderchest-storage-id"), "another-storage");
    result = run();
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /storage\s+identity/i);
    assert.doesNotMatch(await readFile(path.join(root, "docker-calls"), "utf8"), / up /);
    assert.equal(await readFile(path.join(root, "docker/.env"), "utf8"), "ENDER_SETUP_VERSION=1\nPOSTGRES_PASSWORD=unchanged\n");
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
});

test("Linux setup corrects a rejected pending folder without rotating server secrets", { skip: process.platform === "win32" }, async () => {
  await mkdir("backups", { recursive: true });
  const root = await mkdtemp(path.resolve("backups", "pending-storage-test-"));
  try {
    await mkdir(path.join(root, "docker"));
    await mkdir(path.join(root, "bin"));
    await mkdir(path.join(root, "rejected-storage"));
    await writeFile(path.join(root, "rejected-storage/keep.txt"), "user bytes");
    const listener=createServer();
    await new Promise(resolve=>listener.listen(0,"127.0.0.1",resolve));
    const fixturePort=listener.address().port;
    await new Promise(resolve=>listener.close(resolve));
    await writeFile(path.join(root,"setup.sh"),(await readFile("setup.sh","utf8")).replace("port_available 3000",`port_available ${fixturePort}`));
    await mkdir(path.join(root, "scripts"));
    await copyFile("scripts/guided-environment.sh", path.join(root, "scripts/guided-environment.sh"));
    await copyFile("docker/garage.toml", path.join(root, "docker/garage.toml"));
    const config = "ENDER_SETUP_VERSION=1\nPOSTGRES_PASSWORD=unchanged-secret\n";
    await writeFile(path.join(root, "docker/.env.pending"), config);
    await writeFile(path.join(root, "docker/.setup-storage-path.pending"), path.join(root, "rejected-storage"));
    await writeFile(path.join(root, "bin/docker"), `#!/usr/bin/env bash
${linuxComposeMock}
printf '%s\\n' "$*" >> "$TEST_SETUP_ROOT/docker-calls"
if [[ "$*" == *setup-wizard.mjs* ]]; then
  [[ "$*" == *--edit-pending* ]] || exit 9
  printf '%s' "$TEST_SETUP_ROOT/corrected-storage" > docker/.setup-storage-path.pending
  node -e "const s=require('node:net').createServer(c=>c.end());s.listen(4400,'127.0.0.1');setTimeout(()=>s.close(),2200)"
fi
exit 0
`);
    await writeFile(path.join(root, "bin/xdg-open"), "#!/bin/sh\nexit 0\n");
    for (const file of ["docker", "xdg-open"]) await chmod(path.join(root, "bin", file), 0o755);
    const result = spawnSync("bash", [path.join(root, "setup.sh"), "--web"], { encoding: "utf8", env: { ...process.env, TEST_SETUP_ROOT: root, PATH: `${path.join(root, "bin")}:${path.dirname(process.execPath)}:/usr/bin:/bin` } });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(await readFile(path.join(root, "docker-calls"), "utf8"), /setup-wizard.mjs web --edit-pending/);
    assert.equal(await readFile(path.join(root, "docker/.env"), "utf8"), config);
    assert.equal(await readFile(path.join(root, "rejected-storage/keep.txt"), "utf8"), "user bytes");
    assert.equal((await readFile(path.join(root, "docker/.env.storage-identity"), "utf8")).trim(), (await readFile(path.join(root, "corrected-storage/objects/.enderchest-storage-id"), "utf8")).trim());
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
});

test("Linux legacy adoption is explicit and does not replace existing object bytes", { skip: process.platform === "win32" }, async () => {
  await mkdir("backups", { recursive: true });
  const root = await mkdtemp(path.resolve("backups", "adopt-storage-test-"));
  const storage = path.join(root, "storage");
  try {
    await mkdir(path.join(root, "docker"));
    await mkdir(path.join(root, "bin"));
    await mkdir(path.join(storage, "objects"), { recursive: true });
    await copyFile("setup.sh", path.join(root, "setup.sh"));
    await mkdir(path.join(root, "scripts"));
    await copyFile("scripts/guided-environment.sh", path.join(root, "scripts/guided-environment.sh"));
    await copyFile("docker/garage.toml", path.join(root, "docker/garage.toml"));
    await writeFile(path.join(storage, "objects/garage-data"), "existing bytes");
    await writeFile(path.join(root, "docker/.env"), "ENDER_SETUP_VERSION=1\nPOSTGRES_PASSWORD=unchanged\n");
    await writeFile(path.join(root, "docker/.setup-storage-path"), storage);
    await writeFile(path.join(root, "bin/docker"), `#!/usr/bin/env bash\n${linuxComposeMock}\nexit 0\n`);
    await chmod(path.join(root, "bin/docker"), 0o755);
    const run = (...args) => spawnSync("bash", [path.join(root, "setup.sh"), ...args], { encoding: "utf8", env: { ...process.env, PATH: `${path.join(root, "bin")}:${path.dirname(process.execPath)}:/usr/bin:/bin` } });
    let result = run();
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /--adopt-storage/);
    await assert.rejects(readFile(path.join(storage, "objects/.enderchest-storage-id")));
    result = run("--adopt-storage");
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const saved = await readFile(path.join(root, "docker/.env.storage-identity"), "utf8");
    assert.match(saved.trim(), /^[a-f0-9]{32}$/);
    assert.equal(await readFile(path.join(storage, "objects/.enderchest-storage-id"), "utf8"), saved);
    result = run();
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(await readFile(path.join(root, "docker/.env.storage-identity"), "utf8"), saved);
    assert.equal(await readFile(path.join(storage, "objects/garage-data"), "utf8"), "existing bytes");
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
});

test("Linux setup stops before Compose when Docker cannot mount storage or installer files", {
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
    await mkdir(path.join(root, "scripts"));
    await copyFile("scripts/guided-environment.sh", path.join(root, "scripts/guided-environment.sh"));
    await copyFile("docker/garage.toml", path.join(root, "docker/garage.toml"));
    await writeFile(path.join(root, "docker/.env"), "ENDER_SETUP_VERSION=1\n");
    await writeFile(path.join(root, "docker/.setup-storage-path"), storage);
    await writeFile(path.join(root, "docker/.env.storage-identity"), identity);
    await writeFile(path.join(storage, "objects/.enderchest-storage-id"), identity);
    await writeFile(path.join(root, "bin/docker"), `#!/usr/bin/env bash
${linuxComposeMock}
if [[ "$1 $2" == "compose version" ]]; then exit 0; fi
if [[ "$1" == "info" ]]; then printf 'Docker Desktop\\n'; exit 0; fi
if [[ "$1" == "run" ]]; then
  if [[ "$FAIL_MOUNT" == "storage" || "$*" == *"garage.toml"* ]]; then
    printf 'invalid mount config: bind source path does not exist\\n' >&2
    exit 1
  fi
  exit 0
fi
printf 'Unexpected Docker command: %s\\n' "$*" >&2
exit 9
`);
    await chmod(path.join(root, "bin/docker"), 0o755);
    for (const failedMount of ["storage", "project"]) {
      const result = spawnSync("bash", [path.join(root, "setup.sh")], {
        cwd: root,
        env: { ...process.env, FAIL_MOUNT: failedMount, PATH: `${path.join(root, "bin")}:${path.dirname(process.execPath)}:/usr/bin:/bin` },
        encoding: "utf8",
      });
      assert.equal(result.status, 1, result.error?.message ?? result.stderr);
      assert.match(result.stderr, /Settings > Resources > File Sharing/);
      assert.match(result.stderr, /same (extracted )?folder/);
      assert.match(result.stderr, /invalid mount config/);
      assert.match(result.stderr, failedMount === "storage" ? /storage folder/ : /installation folder/);
      assert.equal(await readFile(path.join(root, "docker/.env"), "utf8"), "ENDER_SETUP_VERSION=1\n");
    }
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("Linux resume refuses a missing object folder and a different storage identity", { skip: process.platform === "win32" }, async () => {
  await mkdir("backups", { recursive: true });
  const root = await mkdtemp(path.resolve("backups", "missing-storage-test-"));
  const storage = path.join(root, "storage");
  try {
    await mkdir(path.join(root, "docker"));
    await mkdir(path.join(root, "bin"));
    await copyFile("setup.sh", path.join(root, "setup.sh"));
    await mkdir(path.join(root, "scripts"));
    await copyFile("scripts/guided-environment.sh", path.join(root, "scripts/guided-environment.sh"));
    await copyFile("docker/garage.toml", path.join(root, "docker/garage.toml"));
    await writeFile(path.join(root, "docker/.env"), "ENDER_SETUP_VERSION=1\n");
    await writeFile(path.join(root, "docker/.setup-storage-path"), storage);
    await writeFile(path.join(root, "docker/.env.storage-identity"), identity);
    await writeFile(path.join(root, "bin/docker"), `#!/usr/bin/env bash\n${linuxComposeMock}\nprintf "%s\\n" "$*" >> "$TEST_DOCKER_LOG"\nexit 0\n`);
    await chmod(path.join(root, "bin/docker"), 0o755);
    const log = path.join(root, "docker-calls");
    const run = () => spawnSync("bash", [path.join(root, "setup.sh")], { encoding: "utf8", env: { ...process.env, TEST_DOCKER_LOG: log, PATH: `${path.join(root, "bin")}:${path.dirname(process.execPath)}:/usr/bin:/bin` } });
    let result = run();
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /storage.*missing|storage.*unavailable/i);
    await assert.rejects(readFile(path.join(storage, "objects/.enderchest-storage-id")));
    await mkdir(path.join(storage, "objects"), { recursive: true });
    result = run();
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /storage identity/i);
    await writeFile(path.join(storage, "objects/.enderchest-storage-id"), identity);
    result = run();
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(await readFile(log, "utf8"), / up -d --build --wait/);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    await rm(storage, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("Linux reconciles every interrupted pending sidecar from Compose without resetting credentials", { skip: process.platform === "win32" }, async () => {
  for (const interruption of ["missing", "stale", "promoted"]) {
    const { root, run } = await linuxFixture("setup-路,café-");
    try {
      const storage = path.join(root, "दस्तावेज़, files");
      const config = "ENDER_SETUP_VERSION=1\nPOSTGRES_PASSWORD=original-secret\n";
      await writeFile(path.join(root, "docker/.env.pending"), config);
      await writeFile(path.join(root, "effective-storage"), storage);
      if (interruption !== "missing") await writeFile(path.join(root, interruption === "promoted" ? "docker/.setup-storage-path" : "docker/.setup-storage-path.pending"), path.join(root, "old-storage"));
      let result = run();
      assert.equal(result.status, 0, `${interruption}: ${result.stdout}${result.stderr}`);
      assert.equal(await readFile(path.join(root, "docker/.env"), "utf8"), config);
      assert.equal(await readFile(path.join(root, "docker/.setup-storage-path"), "utf8"), storage);
      await rm(path.join(root, "docker/.setup-storage-path"));
      result = run("setup.sh", ["--check-only"]);
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.equal(await readFile(path.join(root, "docker/.setup-storage-path"), "utf8"), storage);
      const calls = await readFile(path.join(root, "docker-calls"), "utf8");
      assert.doesNotMatch(calls, /--mount|setup-wizard.mjs/);
      assert.ok(calls.includes(`${storage}/objects:/enderchest-storage:ro`));
    } finally { await rm(root, { recursive: true, force: true }); }
  }
});

test("Linux refuses disagreeing app and Garage binds before touching storage", { skip: process.platform === "win32" }, async () => {
  const { root, run } = await linuxFixture();
  try {
    const storage = path.join(root, "storage");
    const config = "ENDER_SETUP_VERSION=1\nPOSTGRES_PASSWORD=original-secret\n";
    await writeFile(path.join(root, "docker/.env.pending"), config);
    await writeFile(path.join(root, "effective-storage"), storage);
    await writeFile(path.join(root, "different-app-storage"), path.join(root, "other/objects"));
    const result = run();
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /storage.*match/);
    assert.equal(await readFile(path.join(root, "docker/.env.pending"), "utf8"), config);
    await assert.rejects(readFile(path.join(storage, "objects/.enderchest-storage-id")));
    assert.doesNotMatch(await readFile(path.join(root, "docker-calls"), "utf8"), / up /);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Linux publishing preserves guided bind storage and identity even without the sidecar", { skip: process.platform === "win32" }, async () => {
  const { root, run } = await linuxFixture();
  try {
    const storage = path.join(root, "original-storage");
    const config = "ENDER_SETUP_VERSION=1\nPOSTGRES_PASSWORD=original-secret\n";
    await writeFile(path.join(root, "docker/.env"), config);
    await writeFile(path.join(root, "effective-storage"), storage);
    await writeFile(path.join(root, "docker/.env.storage-identity"), identity);
    let result = run("publish.sh", ["provider"], "https://files.example.invalid\n");
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.doesNotMatch(await readFile(path.join(root, "docker-calls"), "utf8"), / up |publish-config.mjs/);
    await mkdir(path.join(storage, "objects"), { recursive: true });
    await writeFile(path.join(storage, "objects/.enderchest-storage-id"), identity);
    await rm(path.join(root, "docker/.setup-storage-path"), { force: true });
    result = run("publish.sh", ["provider"], "https://files.example.invalid\n");
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const up = (await readFile(path.join(root, "docker-calls"), "utf8")).split(/\r?\n/).find(line => line.includes(" up "));
    assert.match(up, /compose.install.yml/);
    assert.equal(await readFile(path.join(root, "docker/.env"), "utf8"), config);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Windows corrects old pending storage inside public before creating objects", { skip: process.platform !== "win32" }, async () => {
  const { root, run } = await windowsFixture();
  try {
    const storage = path.join(root, "public", "family");
    const config = "ENDER_SETUP_VERSION=1\nPOSTGRES_PASSWORD=unchanged-secret\n";
    await writeFile(path.join(root, "docker/.env.pending"), config);
    await writeFile(path.join(root, "docker/.setup-storage-path.pending"), storage);
    await writeFile(path.join(root, "corrected.env"), config);
    const result = run();
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(await readFile(path.join(root, "wizard-calls"), "utf8"), /True/);
    await assert.rejects(readFile(path.join(storage, "objects/.enderchest-storage-id")));
    assert.equal(await readFile(path.join(root, "docker/.env"), "utf8"), config);
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
});

test("Linux refuses old pending storage inside public before creating objects", { skip: process.platform === "win32" }, async () => {
  const { root, run } = await linuxFixture();
  try {
    const storage = path.join(root, "public", "family");
    const config = "ENDER_SETUP_VERSION=1\nPOSTGRES_PASSWORD=unchanged-secret\n";
    await writeFile(path.join(root, "docker/.env.pending"), config);
    await writeFile(path.join(root, "docker/.setup-storage-path.pending"), storage);
    // A rejected pending folder must invoke correction. Stop the mocked wizard
    // there so this test needs neither a browser nor a listener on port 4400.
    const mock = path.join(root, "bin/docker");
    await writeFile(mock, (await readFile(mock, "utf8")).replace("exit 0\n", "if [[ \"$*\" == *setup-wizard.mjs* ]]; then exit 9; fi\nexit 0\n"));
    const result = run("setup.sh", ["--web"]);
    assert.notEqual(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout + result.stderr, /source and public directories/);
    await assert.rejects(readFile(path.join(storage, "objects/.enderchest-storage-id")));
    assert.equal(await readFile(path.join(root, "docker/.env.pending"), "utf8"), config);
  } finally { await rm(root, { recursive: true, force: true }); }
});
