# Run on a disposable Windows Docker Desktop machine after Task 7 has supplied
# reviewed GHCR release images. Never point this at an existing installation.
param(
  [Parameter(Mandatory=$true)][string]$DisposableInstallation,
  [Parameter(Mandatory=$true)][string]$ExpectedStorageId,
  [Parameter(Mandatory=$true)][string]$TimeZone,
  [switch]$ConfirmDisposable
)
$ErrorActionPreference='Stop'
if (!$IsWindows -and $env:OS -ne 'Windows_NT') {throw 'Real Windows Docker Desktop is required; this is not a mock acceptance test.'}
if (!$ConfirmDisposable) {throw 'Use -ConfirmDisposable only for a freshly prepared isolated installation with unique container names, volumes, network and ports.'}
$fixture=(Resolve-Path -LiteralPath $DisposableInstallation).Path
$development=(Resolve-Path (Join-Path $PSScriptRoot '..')).Path
if ($fixture -eq $development) {throw 'Acceptance must use a separate disposable fixture directory.'}
if ($ExpectedStorageId -cnotmatch '^[a-f0-9]{32}$') {throw 'Expected storage marker is required.'}
$identity=[IO.File]::ReadAllText((Join-Path $fixture 'docker/.env.storage-identity')).Trim()
if ($identity -cne $ExpectedStorageId) {throw 'Fixture storage identity differs.'}
if (!(Test-Path -LiteralPath (Join-Path $fixture '.disposable-managed-acceptance'))) {throw 'Create the explicit fixture marker only after verifying unique Docker resources.'}
$old=Get-Location
try {
  Set-Location $fixture
  $helper=Join-Path $fixture 'scripts/enable-updates.ps1'
  & $helper -Operation enable -TimeZone $TimeZone -AcceptSevenDayPolicyAndExclusiveWriters
  if (!$?) {throw 'Bootstrap failed; unsupported Desktop metadata is a release blocker, not a passing acceptance.'}
  & $helper -Operation check
  & $helper -Operation enable -TimeZone $TimeZone -AcceptSevenDayPolicyAndExclusiveWriters
  & $helper -Operation start
  & $helper -Operation health
  & $helper -Operation backup
  $plan=Get-Content -LiteralPath 'docker/.managed/intent.json' -Raw | ConvertFrom-Json
  $before=Get-Content -LiteralPath 'docker/.managed/selection/selection.json' -Raw
  & (Join-Path $fixture 'scripts/setup-windows.ps1')
  if ((Get-Content -LiteralPath 'docker/.managed/selection/selection.json' -Raw) -cne $before) {throw 'Setup changed the durable selection.'}
  & $helper -Operation recovery -RecoveryJob $plan.backupId
  Write-Output 'Acceptance commands passed. Separately verify Unicode paths, Desktop restart, active-job refusal, absent/corrupt storage/state refusal, signed public Garage PUT/DELETE rejection and an actual signed dashboard update before release.'
} finally {Set-Location $old}
