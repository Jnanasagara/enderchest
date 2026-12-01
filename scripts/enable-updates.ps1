param(
  [ValidateSet('enable','check','health','start','publish','backup','recovery-image','recovery')][string]$Operation='enable',
  [switch]$AcceptSevenDayPolicyAndExclusiveWriters,
  [string]$TimeZone='',
  [string]$RecoveryJob=''
)
$ErrorActionPreference='Stop'
$root=(Resolve-Path (Join-Path $PSScriptRoot '..')).Path
function Docker-Text([string[]]$Arguments) {
  $value=(& docker @Arguments) -join "`n"
  if ($LASTEXITCODE -ne 0) {throw 'Docker command failed; managed operation stopped.'}
  return $value
}
$previous=Get-Location
$oldEncoding=$OutputEncoding
$consoleEncoding=[Console]::OutputEncoding
try {
  Set-Location $root
  $OutputEncoding=[Text.UTF8Encoding]::new($false)
  [Console]::OutputEncoding=$OutputEncoding
  $folder=Join-Path $root 'docker'
  $managed=Join-Path $folder '.managed'
  if ($Operation -eq 'enable') {
    if (!$AcceptSevenDayPolicyAndExclusiveWriters) {throw 'Acknowledge automatic updates after seven days, brief downtime and exclusive database/object writers with -AcceptSevenDayPolicyAndExclusiveWriters.'}
    foreach ($file in @('bootstrap-worker-image','bootstrap-release.json','.bootstrap-layout.json')) {
      if (!(Test-Path -LiteralPath (Join-Path $folder $file) -PathType Leaf)) {throw 'Reviewed bootstrap tooling and local Docker layout evidence are required; managed updates remain unavailable.'}
    }
    $worker=[IO.File]::ReadAllText((Join-Path $folder 'bootstrap-worker-image')).Trim()
  } else {
    if (!(Test-Path -LiteralPath (Join-Path $managed 'intent.json'))) {throw 'Managed adoption is incomplete; rerun enable with the original release.'}
    $worker=[IO.File]::ReadAllText((Join-Path $managed 'worker-image')).Trim()
  }
  if ($worker -cnotmatch '^ghcr\.io/jnanasagara/enderchest@sha256:[a-f0-9]{64}$') {throw 'Unreviewed worker image; immutable EnderChest digest required.'}
  $context=Docker-Text -Arguments @('context','show')
  $endpoint=Docker-Text -Arguments @('context','inspect',$context,'--format','{{.Endpoints.docker.Host}}')
  if ($endpoint -notmatch '^npipe:////\./pipe/(docker_engine|dockerDesktopLinuxEngine)$' -or $env:DOCKER_HOST -or ($env:DOCKER_CONTEXT -and $env:DOCKER_CONTEXT -ne $context)) {throw 'Selected context must be the existing local Linux Docker Desktop Engine; no context was changed.'}
  if ((Docker-Text -Arguments @('version','--format','{{.Server.Os}}')) -ne 'linux') {throw 'Switch Docker Desktop to Linux containers before local setup.'}
  $id=Docker-Text -Arguments @('info','--format','{{.ID}}')
  if ($Operation -eq 'enable') {
    if (!$TimeZone) {
      $iana=''
      try {if ([TimeZoneInfo]::TryConvertWindowsIdToIanaId([TimeZoneInfo]::Local.Id,[ref]$iana)) {$TimeZone=$iana}} catch {}
      if (!$TimeZone) {throw 'Pass -TimeZone with the verified host IANA zone; Windows-to-IANA conversion is unavailable in this PowerShell version.'}
    }
    $compose=@('compose','--env-file','docker/.env')
    if (Test-Path -LiteralPath 'docker/.env.public') {$compose+=@('--env-file','docker/.env.public')}
    $compose+=@('-f','docker/docker-compose.yml')
    if (Select-String -LiteralPath 'docker/.env' -Pattern '^ENDER_SETUP_VERSION=1$' -Quiet) {
      . (Join-Path $PSScriptRoot 'guided-environment.ps1')
      $compose+=@('-f','docker/compose.install.yml')
    }
    if (Test-Path -LiteralPath 'docker/.env.public') {
      $mode=Select-String -LiteralPath 'docker/.env.public' -Pattern '^PUBLIC_MODE=(domain|funnel|provider)$'
      if (!$mode) {throw 'Saved public mode is unsupported.'}
      $overlay=if ($mode.Matches.Groups[1].Value -eq 'domain') {'docker/compose.production.yml'} else {'docker/compose.public-app.yml'}
      $compose+=@('-f',$overlay)
    }
    $rendered=Docker-Text ($compose+@('config','--format','json'))
    Docker-Text -Arguments @('pull',$worker) | Write-Host
    New-Item -ItemType Directory -Path $managed -Force | Out-Null
    [IO.File]::WriteAllText((Join-Path $managed 'worker-image'),$worker,[Text.UTF8Encoding]::new($false))
    $script=@'
import fs from "node:fs"; import {bootstrap} from "./scripts/bootstrap-updater.mjs";
let input="";for await(const c of process.stdin){input+=c;if(input.length>4194304)throw Error("Compose too large");}
const decode=v=>typeof v==="string"?v.replaceAll("$$","$"):Array.isArray(v)?v.map(decode):v&&typeof v==="object"?Object.fromEntries(Object.entries(v).map(([k,x])=>[k,decode(x)])):v;
try {await bootstrap({release:JSON.parse(fs.readFileSync("/installation/bootstrap-release.json","utf8")),compose:decode(JSON.parse(input)),layout:JSON.parse(fs.readFileSync("/installation/.bootstrap-layout.json","utf8")),acknowledge:"seven-day-policy-and-no-external-writers"});console.log("Managed updates enabled.");}
catch(e){console.error("Managed setup stopped: "+e.message);process.exitCode=1;}
'@
    $rendered | & docker run --rm -i --network none --entrypoint node --mount "type=bind,source=$folder,target=/installation,readonly" --mount "type=bind,source=$managed,target=/managed" --mount 'type=bind,source=/var/run/docker.sock,target=/var/run/docker.sock' -e ENDER_HOST_OS=windows -e "ENDER_HOST_INSTALL=$folder" -e "ENDER_DOCKER_CONTEXT=$context" -e "ENDER_DOCKER_ENDPOINT=$endpoint" -e "ENDER_DOCKER_ID=$id" -e "ENDER_HOST_TIMEZONE=$TimeZone" $worker --input-type=module -e $script
    if ($LASTEXITCODE -ne 0) {throw 'Managed setup was refused or interrupted. Preserve the adoption record and existing storage.'}
  } else {
    & docker run --rm --network none --entrypoint node --mount "type=bind,source=$managed,target=/managed" --mount 'type=bind,source=/var/run/docker.sock,target=/var/run/docker.sock' -e "ENDER_RECOVERY_JOB=$RecoveryJob" $worker scripts/managed-operations.mjs $Operation
    if ($LASTEXITCODE -ne 0) {throw 'Managed operation was refused; inspect local recovery state.'}
  }
} finally {Set-Location $previous;$OutputEncoding=$oldEncoding;[Console]::OutputEncoding=$consoleEncoding}
