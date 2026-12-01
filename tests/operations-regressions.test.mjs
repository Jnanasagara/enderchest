import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";

async function fixture(prefix) {
  await mkdir("tmp", { recursive: true });
  const root = await mkdtemp(path.resolve("tmp", prefix));
  for (const directory of ["scripts", "docker", "fake-remote"]) await mkdir(path.join(root, directory));
  for (const extension of ["ps1", "sh"]) await copyFile(`scripts/guided-environment.${extension}`, path.join(root, `scripts/guided-environment.${extension}`));
  await writeFile(path.join(root, "docker/.env"), "ENDER_SETUP_VERSION=1\n");
  return root;
}
const removeFixture = root => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

test("release archives exclude arbitrary object storage and backup generations while retaining ordinary sources", async () => {
  const root = await fixture("release-regression-");
  try {
    const source = await readFile("scripts/build-release.mjs", "utf8");
    for (const file of JSON.parse(source.match(/const files = (\[.*\]);/)[1])) await writeFile(path.join(root, file), file === "package.json" ? JSON.stringify({ version: "0.0.0-test" }) : "ordinary source\n");
    for (const directory of JSON.parse(source.match(/const directories = (\[.*\]);/)[1])) await mkdir(path.join(root, directory), { recursive: true });
    await copyFile("scripts/build-release.mjs", path.join(root, "scripts/build-release.mjs"));
    for (const directory of ["public/family-data/objects", "app/custom/objects", "public/enderchest-20261115T010203Z/storage"]) {
      await mkdir(path.join(root, directory), { recursive: true });
      await writeFile(path.join(root, directory, "private-sentinel.bin"), "private user bytes");
    }
    await writeFile(path.join(root, "public/ordinary.txt"), "public source");
    const built = spawnSync(process.execPath, [path.join(root, "scripts/build-release.mjs"), "--output", path.join(root, "release-output")], { encoding: "utf8" });
    assert.equal(built.status, 0, built.stdout + built.stderr);
    const archive = path.join(root, "release-output/EnderChest-0.0.0-test.tar.gz");
    const listed = spawnSync("tar", ["-tzf", archive], { encoding: "utf8" });
    assert.equal(listed.status, 0, listed.stderr);
    assert.doesNotMatch(listed.stdout, /private-sentinel|\/objects\/|enderchest-20261115T010203Z/);
    assert.match(listed.stdout, /public\/ordinary.txt/);
    assert.match(listed.stdout, /scripts\/build-release\.mjs/, "Packaged build:release and operations tests need the release builder");
  } finally { await removeFixture(root); }
});

const gitBash = "C:/Program Files/Git/bin/bash.exe";
test("Linux backup returns failure if its stopped application cannot restart", { skip: process.platform === "win32" && !existsSync(gitBash) }, async () => {
  const root = await fixture("backup-shell-regression-");
  try {
    await mkdir(path.join(root, "bin"));
    await copyFile("scripts/backup-all.sh", path.join(root, "scripts/backup-all.sh"));
    await writeFile(path.join(root, "bin/docker"), `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$TEST_ROOT_UNIX/docker-calls"
if [[ "$*" == *"ps --status running --services"* ]]; then printf 'app\\n'; exit 0; fi
if [[ "$*" == *"exec -T postgres"* ]]; then printf 'synthetic dump'; exit 0; fi
if [[ "$*" == *"storage-archive.mjs backup"* ]]; then
  next=false
  for value in "$@"; do
    if [[ "$next" == true ]]; then directory="${"${value%:/backup}"}"; mkdir -p "$directory"; printf '{}' > "$directory/manifest.json"; break; fi
    [[ "$value" != --volume ]] || next=true
  done
  exit 0
fi
if [[ "$*" == *"start app"* ]]; then printf 'Synthetic app restart failure\\n' >&2; exit 1; fi
exit 0
`);
    const command = process.platform === "win32" ? 'export TEST_ROOT_UNIX="$(cygpath -u "$TEST_ROOT")";' : 'export TEST_ROOT_UNIX="$TEST_ROOT";';
    const run = spawnSync(process.platform === "win32" ? gitBash : "bash", ["-c", `${command} chmod +x "$TEST_ROOT_UNIX/bin/docker"; export PATH="$TEST_ROOT_UNIX/bin:$PATH"; bash "$TEST_ROOT_UNIX/scripts/backup-all.sh"`], { encoding: "utf8", env: { ...process.env, TEST_ROOT: root } });
    assert.notEqual(run.status, 0, run.stdout + run.stderr);
    assert.match(run.stderr, /restart|start/i);
    assert.doesNotMatch(run.stdout, /Complete backup:/);
  } finally { await removeFixture(root); }
});

async function windowsBackup(mode, guided = true) {
  const root = await fixture("backup-ps-regression-");
  if (!guided) await writeFile(path.join(root, "docker/.env"), "POSTGRES_PASSWORD=manual\n");
  await copyFile("scripts/backup-all.ps1", path.join(root, "scripts/backup-all.ps1"));
  await writeFile(path.join(root, "wrapper.ps1"), `
Import-Module (Join-Path $PSHOME 'Modules/Microsoft.PowerShell.Utility') -Force
function global:docker {
  $global:LASTEXITCODE=0
  [IO.File]::AppendAllText((Join-Path $env:TEST_ROOT 'docker-calls'), (ConvertTo-Json -Compress -InputObject @($args)) + [Environment]::NewLine)
  if ($env:TEST_ENVIRONMENT -eq 'yes') {
    if ($env:TEST_GUIDED -eq 'yes' -and ($env:S3_ENDPOINT -or $env:ENDER_STORAGE_ROOT -or $env:S3_ACCESS_KEY_ID)) { throw 'Inherited infrastructure reached backup' }
    if ($env:TEST_GUIDED -eq 'no' -and $env:S3_ENDPOINT -ne 'http://manual.invalid') { throw 'Manual override was lost' }
  }
  if ($args -contains 'ps') { if ($args -contains '--services') { return 'app' }; return 'custom-postgres-id' }
  if ($args -contains 'exec' -and $args[-1] -match '--file=([^ ]+)') {
    [IO.File]::WriteAllText((Join-Path $env:TEST_ROOT ('fake-remote/' + [IO.Path]::GetFileName($Matches[1]))), 'synthetic dump')
    if ($env:TEST_MODE -eq 'dump-failure') { $global:LASTEXITCODE=7 }; return
  }
  if ($args -contains 'rm') { Remove-Item -LiteralPath (Join-Path $env:TEST_ROOT ('fake-remote/' + [IO.Path]::GetFileName($args[-1]))) -ErrorAction SilentlyContinue; return }
  if ($args[0] -eq 'cp') {
    if ($env:TEST_MODE -eq 'copy-failure') { $global:LASTEXITCODE=8; return }
    [IO.File]::WriteAllText($args[-1], 'synthetic dump'); return
  }
  if ($args -contains '/app/scripts/storage-archive.mjs') {
    $mount=$args[[array]::IndexOf($args,'--volume')+1]; $storage=$mount.Substring(0,$mount.LastIndexOf(':/backup'))
    [IO.Directory]::CreateDirectory($storage) | Out-Null
    [IO.File]::WriteAllText((Join-Path $storage 'manifest.json'), '{"version":1,"objects":[]}')
  }
}
& (Join-Path $env:TEST_ROOT 'scripts/backup-all.ps1')
`);
  const run = spawnSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.join(root, "wrapper.ps1")], { encoding: "utf8", env: { ...process.env, TEST_ROOT: root, TEST_MODE: mode, TEST_ENVIRONMENT: mode === "environment" ? "yes" : "no", TEST_GUIDED: guided ? "yes" : "no", ...(mode === "environment" ? { S3_ENDPOINT: "http://manual.invalid", ENDER_STORAGE_ROOT: "wrong-drive", S3_ACCESS_KEY_ID: "wrong-key" } : {}) } });
  return { root, run, calls: (await readFile(path.join(root, "docker-calls"), "utf8").catch(() => "")).trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line)) };
}

for (const mode of ["success", "copy-failure", "dump-failure"]) {
  test(`Windows backup removes its temporary dump after ${mode} and discovers the PostgreSQL container`, { skip: process.platform !== "win32" }, async () => {
    const { root, run, calls } = await windowsBackup(mode);
    try {
      assert.equal(run.status, mode === "success" ? 0 : 1, run.stdout + run.stderr);
      assert.deepEqual(await readdir(path.join(root, "fake-remote")), []);
      if (mode === "success") assert.match(calls.find(args => args[0] === "cp")[1], /^custom-postgres-id:\/tmp\//);
      assert.ok(calls.some(args => args.includes("start")), "The original app must be restarted even on failure");
    } finally { await removeFixture(root); }
  });
}

async function recoveryFixture(requireMigrations, existingProject = false, environment = false) {
  const root = await fixture("recovery-regression-");
  await copyFile("scripts/recovery-drill.ps1", path.join(root, "scripts/recovery-drill.ps1"));
  const backup = path.join(root, "backup");
  await mkdir(path.join(backup, "storage"), { recursive: true });
  const dump = "synthetic old schema", manifest = '{"version":1,"objects":[]}';
  await writeFile(path.join(backup, "database.dump"), dump);
  await writeFile(path.join(backup, "storage/manifest.json"), manifest);
  await writeFile(path.join(backup, "backup-complete.json"), JSON.stringify({ databaseSha256: createHash("sha256").update(dump).digest("hex"), manifestSha256: createHash("sha256").update(manifest).digest("hex") }));
  await writeFile(path.join(root, "wrapper.ps1"), `
Import-Module (Join-Path $PSHOME 'Modules/Microsoft.PowerShell.Utility') -Force
$global:migrated=$env:TEST_MIGRATIONS -ne 'yes'; $global:garageReady=$true
function global:docker {
  $global:LASTEXITCODE=0
  [IO.File]::AppendAllText((Join-Path $env:TEST_ROOT 'docker-calls'), (ConvertTo-Json -Compress -InputObject @($args)) + [Environment]::NewLine)
  if ($env:TEST_ENVIRONMENT -eq 'yes' -and ($env:S3_ACCESS_KEY_ID -or $env:POSTGRES_DB)) { throw 'Inherited infrastructure reached recovery' }
  if ($args[0] -eq 'ps' -and $env:TEST_EXISTING -eq 'yes') { return 'existing-project-container' }
  if ($args -contains 'ps' -and $args -contains '-q') { return 'recovery-postgres-id' }
  if (($args -join ' ') -match 'migrate.sh') { $global:migrated=$true }
  if ($args -contains 'up' -and $args[-1] -eq 'app' -and !$global:migrated) { $global:LASTEXITCODE=9; return }
  if ($args -contains 'restart') { $global:garageReady=$false }
  if ($args -contains 'up' -and $args -contains '--wait' -and $args[-1] -eq 'garage') { $global:garageReady=$true }
  if ($args -contains '/app/scripts/verify-storage.mjs' -and !$global:garageReady) { $global:LASTEXITCODE=10 }
}
& (Join-Path $env:TEST_ROOT 'scripts/recovery-drill.ps1') -BackupPath (Join-Path $env:TEST_ROOT 'backup') -Project 'recovery-regression'
`);
  const run = spawnSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.join(root, "wrapper.ps1")], { encoding: "utf8", env: { ...process.env, TEST_ROOT: root, TEST_MIGRATIONS: requireMigrations ? "yes" : "no", TEST_EXISTING: existingProject ? "yes" : "no", TEST_ENVIRONMENT: environment ? "yes" : "no", ...(environment ? { S3_ACCESS_KEY_ID: "wrong-key", POSTGRES_DB: "wrong-db" } : {}) } });
  const calls = (await readFile(path.join(root, "docker-calls"), "utf8").catch(() => "")).trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
  return { root, run, calls };
}

test("recovery migrates the restored old schema before starting the current app", { skip: process.platform !== "win32" }, async () => {
  const { root, run, calls } = await recoveryFixture(true);
  try {
    assert.equal(run.status, 0, run.stdout + run.stderr);
    const migrated = calls.findIndex(args => args.some(value => value.includes("migrate.sh")));
    const app = calls.findIndex(args => args.includes("up") && args.at(-1) === "app");
    assert.ok(migrated >= 0 && migrated < app);
  } finally { await removeFixture(root); }
});

test("recovery waits for Garage readiness after restart before verifying bytes", { skip: process.platform !== "win32" }, async () => {
  const { root, run, calls } = await recoveryFixture(false);
  try {
    assert.equal(run.status, 0, run.stdout + run.stderr);
    const restarted = calls.findIndex(args => args.includes("restart"));
    const waited = calls.findIndex((args, index) => index > restarted && args.includes("up") && args.includes("--wait") && args.at(-1) === "garage");
    const verified = calls.findIndex((args, index) => index > restarted && args.includes("/app/scripts/verify-storage.mjs"));
    assert.ok(waited > restarted && waited < verified);
  } finally { await removeFixture(root); }
});

test("recovery refuses an existing Compose project before changing its services", { skip: process.platform !== "win32" }, async () => {
  const { root, run, calls } = await recoveryFixture(false, true);
  try {
    assert.equal(run.status, 1, run.stdout + run.stderr);
    assert.equal(calls.some(args => args.includes("up") || args.includes("cp")), false);
    assert.match(run.stderr, /project.*exists|project.*use/i);
  } finally { await removeFixture(root); }
});

for (const guided of [true, false]) test(`Windows ${guided ? "guided" : "manual"} backup applies the infrastructure environment policy`, { skip: process.platform !== "win32" }, async () => {
  const { root, run } = await windowsBackup("environment", guided);
  try { assert.equal(run.status, 0, run.stdout + run.stderr); } finally { await removeFixture(root); }
});

test("Windows guided recovery ignores inherited database and S3 credentials", { skip: process.platform !== "win32" }, async () => {
  const { root, run } = await recoveryFixture(false, false, true);
  try { assert.equal(run.status, 0, run.stdout + run.stderr); } finally { await removeFixture(root); }
});

test("Linux guided backup ignores inherited storage and S3 configuration", { skip: process.platform === "win32" }, async () => {
  const root = await fixture("backup-guided-env-");
  try {
    await mkdir(path.join(root, "bin"));
    await copyFile("scripts/backup-all.sh", path.join(root, "scripts/backup-all.sh"));
    await writeFile(path.join(root, "bin/docker"), `#!/usr/bin/env bash
if [[ -n "\${S3_ENDPOINT:-}" || -n "\${ENDER_STORAGE_ROOT:-}" ]]; then echo 'Inherited configuration' >&2; exit 19; fi
if [[ "$*" == *"exec -T postgres"* ]]; then echo 'synthetic dump'; fi
if [[ "$*" == *"storage-archive.mjs backup"* ]]; then
  next=false
  for value in "$@"; do
    if [[ "$next" == true ]]; then directory="${"${value%:/backup}"}"; mkdir -p "$directory"; echo '{}' > "$directory/manifest.json"; break; fi
    [[ "$value" != --volume ]] || next=true
  done
fi
exit 0
`);
    const run = spawnSync("bash", ["-c", 'chmod +x "$TEST_ROOT/bin/docker"; export PATH="$TEST_ROOT/bin:$PATH"; bash "$TEST_ROOT/scripts/backup-all.sh"'], { encoding: "utf8", env: { ...process.env, TEST_ROOT: root, S3_ENDPOINT: "http://wrong.invalid", ENDER_STORAGE_ROOT: "/wrong-drive" } });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.match(run.stdout, /Complete backup:/);
  } finally { await removeFixture(root); }
});

test("managed shell launchers dispatch before legacy Docker builds or backup path creation", async () => {
  const root=await fixture("managed-dispatch-");
  try {
    await mkdir(path.join(root,"docker/.managed"));
    await writeFile(path.join(root,"docker/.managed/intent.json"),"{}");
    await writeFile(path.join(root,"scripts/enable-updates.sh"),'#!/usr/bin/env bash\nprintf "%s\\n" "$*" >> managed-calls\n');
    for (const [source,target,args,op] of [["setup.sh","setup.sh",[],"start"],["setup.sh","setup.sh",["--check-only"],"check"],
      ["publish.sh","publish.sh",[],"publish"],["scripts/health-check.sh","scripts/health-check.sh",[],"health"],
      ["scripts/backup-all.sh","scripts/backup-all.sh",[],"backup"]]) {
      await copyFile(source,path.join(root,target));
      const result=spawnSync("bash",[path.join(root,target),...args],{encoding:"utf8"});
      assert.equal(result.status,0,result.stderr);
      assert.equal((await readFile(path.join(root,"managed-calls"),"utf8")).trim().split("\n").at(-1),op);
    }
    const denied=spawnSync("bash",[path.join(root,"scripts/backup-all.sh"),"other-backup-root"],{encoding:"utf8"});
    assert.notEqual(denied.status,0);
    assert.match(denied.stderr,/registered|overrides/i);
  } finally {await removeFixture(root);}
});
