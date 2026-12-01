param([switch]$EditPending, [switch]$AdoptStorage, [switch]$CheckOnly)

$ErrorActionPreference = "Stop"
$root = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
if ((Test-Path -LiteralPath (Join-Path $root 'docker/.managed/intent.json')) -or (Test-Path -LiteralPath (Join-Path $root 'docker/.managed/in-progress'))) {
  if ($EditPending -or $AdoptStorage) {throw 'Managed setup uses durable selection; legacy edits are unavailable.'}
  $operation=if ($CheckOnly) {'check'} else {'start'}
  & (Join-Path $PSScriptRoot 'enable-updates.ps1') -Operation $operation
  return
}
$previous = Get-Location
$envFile = Join-Path $root "docker/.env"
$pendingEnv = Join-Path $root "docker/.env.pending"
$storageFile = Join-Path $root "docker/.setup-storage-path"
$pendingStorage = Join-Path $root "docker/.setup-storage-path.pending"
$identityFile = Join-Path $root "docker/.env.storage-identity"
$compose = @("compose", "--env-file", "docker/.env", "-f", "docker/docker-compose.yml", "-f", "docker/compose.install.yml")

function Invoke-Docker([string[]]$Arguments) {
  & docker @Arguments
  if ($LASTEXITCODE -ne 0) { throw "Docker command failed with exit code $LASTEXITCODE" }
}

function Set-SetupCompose([string]$Configuration) {
  $script:compose = @("compose", "--env-file", $Configuration)
  if (Test-Path -LiteralPath "docker/.env.public") { $script:compose += @("--env-file", "docker/.env.public") }
  $script:compose += @("-f", "docker/docker-compose.yml", "-f", "docker/compose.install.yml")
  if (Test-Path -LiteralPath "docker/.env.public") {
    $setting = Select-String -LiteralPath "docker/.env.public" -Encoding UTF8 -Pattern '^PUBLIC_MODE=(funnel|provider|domain)$'
    if (!$setting) { throw "Public connection settings are incomplete. No data was changed." }
    $overlay = if ($setting.Matches.Groups[1].Value -eq "domain") { "docker/compose.production.yml" } else { "docker/compose.public-app.yml" }
    $script:compose += @("-f", $overlay)
  }
}

function Get-ComposeStorageRoot {
  $encoding = [Console]::OutputEncoding
  try {
    [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
    $json = (& docker @compose config --format json) -join "`n"
    if ($LASTEXITCODE -ne 0) { throw "Invalid configuration" }
    $config = ConvertFrom-Json $json
    $garage = @($config.services.garage.volumes | Where-Object { $_.target -eq "/var/lib/garage/data" })
    $app = @($config.services.app.volumes | Where-Object { $_.target -eq "/status/storage" })
    if ($garage.Count -ne 1 -or $app.Count -ne 1 -or $garage[0].type -ne "bind" -or $app[0].type -ne "bind") { throw "Storage must use matching bind mounts" }
    # Compose's rendered configuration escapes literal dollars for re-use.
    $source = [IO.Path]::GetFullPath($garage[0].source.Replace('$$', '$')).TrimEnd('\', '/')
    $appSource = [IO.Path]::GetFullPath($app[0].source.Replace('$$', '$')).TrimEnd('\', '/')
    if ($source -ine $appSource -or $source -notmatch '^[A-Za-z]:[/\\]' -or [IO.Path]::GetFileName($source) -cne "objects") { throw "Storage mounts do not match" }
    return [IO.Path]::GetDirectoryName($source)
  } catch { throw "Effective Docker storage configuration is invalid or its app and Garage storage mounts do not match. Saved credentials were kept; correct an unfinished setup with -EditPending, or restore the existing installation configuration." }
  finally { [Console]::OutputEncoding = $encoding }
}

function Save-StorageRecord([string]$File, [string]$StorageRoot) {
  if ((Test-Path -LiteralPath $File) -and (Get-Item -LiteralPath $File -Force).LinkType) { throw "Storage record cannot be a link." }
  [IO.File]::WriteAllText($File, $StorageRoot, [Text.UTF8Encoding]::new($false))
}

function Assert-PortAvailable([int]$Port) {
  $listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Any, $Port)
  try { $listener.Start() }
  catch { throw "Port $Port is already in use. Close the other program using it, then rerun setup. No EnderChest data was changed." }
  finally { $listener.Stop() }
}

function Assert-FreshInstall([bool]$Effective = $false) {
  $containers = & docker ps -a --format '{{.Names}}'
  if ($LASTEXITCODE -ne 0) { throw "Cannot inspect Docker containers" }
  foreach ($name in @("enderchest_app", "enderchest_postgres", "enderchest_garage")) {
    if ($containers -contains $name) { throw "An EnderChest container already exists. Setup will not replace it." }
  }
  $volumes = & docker volume ls --format '{{.Name}}'
  if ($LASTEXITCODE -ne 0) { throw "Cannot inspect Docker volumes" }
  $protected = @("docker_enderchest_postgres_data", "docker_enderchest_garage_meta", "docker_enderchest_garage_data")
  if ($Effective) {
    $json = (& docker @compose config --format json) -join "`n"
    if ($LASTEXITCODE -ne 0) { throw "Cannot inspect effective Docker volumes. No services were started." }
    $config = ConvertFrom-Json $json
    if (!$config.volumes) { throw "Effective Docker volume configuration is missing." }
    foreach ($volume in $config.volumes.PSObject.Properties) {
      if (!$volume.Value.name) { throw "Effective Docker volume name is missing." }
      $protected += $volume.Value.name
    }
  }
  foreach ($name in $protected) {
    if ($volumes -contains $name) { throw "Existing EnderChest data volume $name found. Setup will not replace it." }
  }
}

function Start-Wizard([bool]$Edit = $false) {
  Assert-PortAvailable 4400
  $hostRoot = $root.Replace("\", "/")
  $job = Start-Job -ScriptBlock {
    param($projectRoot, $storageRoot, $editStorage)
    Set-Location $projectRoot
    $wizardArgs = @("run", "--rm", "-p", "127.0.0.1:4400:4400", "-v", "${projectRoot}:/setup", "-e", "ENDER_HOST_ROOT=$storageRoot", "-e", "ENDER_HOST_OS=windows", "-w", "/setup", "node:22-bookworm", "node", "scripts/setup-wizard.mjs", "web")
    if ($editStorage) { $wizardArgs += "--edit-pending" }
    & docker @wizardArgs
    if ($LASTEXITCODE -ne 0) { throw "The setup wizard container failed" }
  } -ArgumentList $root, $hostRoot, $Edit
  try {
    $ready = $false
    for ($i = 0; $i -lt 180; $i++) {
      if ($job.State -ne "Running") { break }
      try {
        $response = Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:4400/health" -TimeoutSec 1
        if ($response.StatusCode -eq 200) { $ready = $true; break }
      } catch { Start-Sleep -Seconds 1 }
    }
    if (!$ready) { throw "The setup page did not start. Check Docker Desktop and port 4400." }
    Write-Host "Setup page: http://127.0.0.1:4400"
    Start-Process "http://127.0.0.1:4400/"
    Wait-Job $job | Out-Null
    Receive-Job $job
    if ($job.State -ne "Completed") { throw "Setup was not completed." }
  } finally {
    if ($job.State -eq "Running") { Stop-Job $job }
    Remove-Job $job -Force
  }
}

function Assert-StorageFolder([string]$StorageRoot, [bool]$Resume) {
  if (![IO.Path]::IsPathRooted($StorageRoot) -or $StorageRoot -notmatch '^[A-Za-z]:[/\\]') { throw "Storage path must be an absolute Windows drive path" }
  if (!$Resume) {
    $prefix = $root.TrimEnd('\', '/') + [IO.Path]::DirectorySeparatorChar
    $normalized = [IO.Path]::GetFullPath($StorageRoot)
    if ($normalized.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) {
      $first = ($normalized.Substring($prefix.Length) -split '[/\\]')[0]
      if ($first -in @("public", "app", "site", "docker", "docs", "migrations", "scripts", "tests", "node_modules", ".next", ".git")) {
        throw "Choose a storage folder outside the application source and public directories."
      }
    }
  }
  $objects = Join-Path $StorageRoot "objects"
  if ($Resume -and (!(Test-Path -LiteralPath $StorageRoot -PathType Container) -or !(Test-Path -LiteralPath $objects -PathType Container))) {
    throw "Established storage is missing or unavailable at '$StorageRoot'. Mount the original drive; setup will not create replacement storage."
  }
  if (Test-Path -LiteralPath $StorageRoot) {
    $item = Get-Item -LiteralPath $StorageRoot -Force
    if (!$item.PSIsContainer -or $item.LinkType) { throw "Storage path must be a real folder, not a file or link" }
    if (!$Resume) {
      $entries = @(Get-ChildItem -LiteralPath $StorageRoot -Force)
      if ($entries.Count -gt 0 -and !($entries.Count -eq 1 -and $entries[0].Name -eq "objects" -and !$entries[0].LinkType -and (@(Get-ChildItem -LiteralPath $entries[0].FullName -Force).Count -eq 0 -or (Test-StorageIdentity $StorageRoot)))) {
        throw "Storage folder is not empty. Choose a new or empty folder; no files were changed."
      }
    }
  }
  if (Test-Path -LiteralPath $objects) {
    $item = Get-Item -LiteralPath $objects -Force
    if (!$item.PSIsContainer -or $item.LinkType) { throw "Objects path must be a real folder" }
  } elseif (!$Resume) { New-Item -ItemType Directory -Path $objects -Force | Out-Null }
}

function Test-StorageIdentity([string]$StorageRoot) {
  $marker = Join-Path $StorageRoot "objects/.enderchest-storage-id"
  if (!(Test-Path -LiteralPath $identityFile -PathType Leaf) -or !(Test-Path -LiteralPath $marker -PathType Leaf)) { return $false }
  if ((Get-Item -LiteralPath $identityFile -Force).LinkType -or (Get-Item -LiteralPath $marker -Force).LinkType) { return $false }
  $expected = (Get-Content -LiteralPath $identityFile -Raw -Encoding UTF8).Trim()
  return $expected -match '^[a-f0-9]{32}$' -and (Get-Content -LiteralPath $marker -Raw -Encoding UTF8).Trim() -ceq $expected
}

function Save-StorageIdentity([string]$StorageRoot) {
  $marker = Join-Path $StorageRoot "objects/.enderchest-storage-id"
  foreach ($file in @($marker, $identityFile)) {
    if ((Test-Path -LiteralPath $file) -and (Get-Item -LiteralPath $file -Force).LinkType) { throw "Storage identity cannot be a link." }
  }
  if (Test-Path -LiteralPath $marker) {
    $value = (Get-Content -LiteralPath $marker -Raw -Encoding UTF8).Trim()
    if ($value -notmatch '^[a-f0-9]{32}$') { throw "Storage identity is invalid. No data was changed." }
  } else {
    $value = [guid]::NewGuid().ToString("N")
    $stream = [IO.File]::Open($marker, [IO.FileMode]::CreateNew)
    try { $bytes = [Text.Encoding]::ASCII.GetBytes($value); $stream.Write($bytes, 0, $bytes.Length) } finally { $stream.Dispose() }
  }
  [IO.File]::WriteAllText($identityFile, $value, [Text.Encoding]::ASCII)
}

function Assert-DockerStorageMount([string]$StorageRoot) {
  $objects = (Join-Path $StorageRoot "objects").Replace("\", "/")
  if (!(Test-Path -LiteralPath $objects -PathType Container)) { throw "Established storage is missing or unavailable." }
  $output = & docker run --rm --volume "${objects}:/enderchest-storage:ro" node:22-bookworm node -e "require('node:fs').readdirSync('/enderchest-storage')" 2>&1
  if ($LASTEXITCODE -ne 0) {
    throw "Docker Desktop cannot access the storage folder '$objects'. $($output | Out-String) Open Docker Desktop Settings > Resources > File Sharing, share that drive or folder, apply the change, then rerun setup from this same folder. No stored data was removed."
  }
}

function Assert-DockerProjectMount {
  $garageConfig = (Join-Path $root "docker/garage.toml").Replace("\", "/")
  if (!(Test-Path -LiteralPath $garageConfig -PathType Leaf)) { throw "The installation's docker/garage.toml file is missing." }
  $output = & docker run --rm --volume "${garageConfig}:/enderchest-garage.toml:ro" node:22-bookworm node -e "require('node:fs').readFileSync('/enderchest-garage.toml')" 2>&1
  if ($LASTEXITCODE -ne 0) {
    throw "Docker Desktop cannot access the EnderChest installation folder '$root'. $($output | Out-String) Open Docker Desktop Settings > Resources > File Sharing and share this installation folder, keeping the storage drive shared too. Apply the change, then rerun setup from this same folder."
  }
}

try {
  Set-Location $root
  if (!(Get-Command docker -ErrorAction SilentlyContinue)) { throw "Docker Desktop was not found. Install it, start it, then rerun setup: https://docs.docker.com/desktop/setup/install/windows-install/" }
  & docker compose version *> $null
  if ($LASTEXITCODE -ne 0) { throw "Docker Compose v2 is missing. Update or reinstall Docker Desktop, then check 'docker compose version'." }
  & docker info --format '{{.ServerVersion}}' *> $null
  if ($LASTEXITCODE -ne 0) { throw "Docker Desktop is installed but its engine is not ready. Open Docker Desktop, wait for it to start, then run 'docker info' and rerun setup." }
  . (Join-Path $PSScriptRoot "guided-environment.ps1")
  if ($CheckOnly -and !(Test-Path -LiteralPath $envFile)) { throw "Complete guided setup before checking an existing installation." }
  if (Test-Path -LiteralPath $envFile) {
    if (!(Select-String -LiteralPath $envFile -Encoding UTF8 -Pattern '^ENDER_SETUP_VERSION=1$' -Quiet)) {
      Write-Host "An existing manually configured EnderChest installation was found. Setup made no changes."
      exit 0
    }
    Set-SetupCompose "docker/.env"
    $storageRoot = Get-ComposeStorageRoot
    Save-StorageRecord $storageFile $storageRoot
    Assert-StorageFolder $storageRoot $true
    if (!(Test-Path -LiteralPath $identityFile) -and $AdoptStorage) { Save-StorageIdentity $storageRoot }
    if (!(Test-StorageIdentity $storageRoot)) { throw "Storage identity is missing or does not match. Mount the original storage drive. For an older installation, verify its existing objects first, then run powershell -NoProfile -ExecutionPolicy Bypass -File scripts/setup-windows.ps1 -AdoptStorage once. No replacement storage was created." }
    Assert-DockerStorageMount $storageRoot
    Assert-DockerProjectMount
  } else {
    Assert-FreshInstall
    Assert-PortAvailable 3000
    if (!(Test-Path -LiteralPath $pendingEnv)) {
      if (Test-Path -LiteralPath $pendingStorage) { throw "Pending account configuration is missing. No credentials were reset." }
      Start-Wizard
    } elseif ($EditPending) {
      Start-Wizard $true
    }
    if (!(Test-Path -LiteralPath $pendingEnv)) { throw "Setup is incomplete. No existing data was changed." }
    while ($true) {
      Set-SetupCompose "docker/.env.pending"
      try {
        $storageRoot = Get-ComposeStorageRoot
        Save-StorageRecord $pendingStorage $storageRoot
        Assert-StorageFolder $storageRoot $false
        break
      }
      catch {
        Write-Host $_.Exception.Message
        Write-Host "Correct the unfinished storage-folder choice. Your saved administrator and server secrets will be kept."
        Start-Wizard $true
      }
    }
    Assert-FreshInstall $true
    Assert-DockerStorageMount $storageRoot
    Assert-DockerProjectMount
    if (!(Test-StorageIdentity $storageRoot)) { Save-StorageIdentity $storageRoot }
    Move-Item -LiteralPath $pendingStorage -Destination $storageFile -Force
    Move-Item -LiteralPath $pendingEnv -Destination $envFile
  }
  Set-SetupCompose "docker/.env"
  if ((Get-ComposeStorageRoot) -ine $storageRoot) { throw "Effective Docker storage changed during setup. No services were started." }
  if ($CheckOnly) { Write-Host "Storage identity and effective Docker storage verified."; return }
  Write-Host "Starting EnderChest. The first build can take several minutes..."
  New-Item -ItemType Directory -Path (Join-Path $root "backups") -Force | Out-Null
  & docker @compose up -d --build --wait
  if ($LASTEXITCODE -ne 0) { throw "Docker could not start EnderChest. Read the error above, check free disk space and port 3000, then rerun setup. Existing volumes and files were not removed." }
  Write-Host "EnderChest is ready at http://localhost:3000"
  Write-Host "Uploaded file bytes: $storageRoot\objects"
  Write-Host "For access outside this computer, follow docs/public-access.md before sharing invitation links."
  Start-Process "http://localhost:3000"
} catch {
  Write-Error $_.Exception.Message
  exit 1
} finally {
  Set-Location $previous
}
