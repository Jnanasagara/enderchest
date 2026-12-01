# Operating EnderChest

Run these commands from the installed EnderChest directory. Keep `docker/.env`,
`docker/.env.public` (when present), `docker/.env.storage-identity`, and the selected storage folder with that
installation. The public product website does not operate individual hosts.

The effective Docker configuration is the authority for a guided installation's
storage path. Setup verifies that the app and Garage bind the same `objects`
folder, then reconstructs a missing or stale `.setup-storage-path` record from
that configuration. It can also recover interrupted pending-settings writes or
path-record promotion without replacing saved credentials. Established storage
must still pass the identity check. Publishing runs the same check before
starting services, including when the derived path record is missing.

## Check health

On Linux:

```bash
bash scripts/health-check.sh
```

On Windows:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/health-check.ps1
```

Both commands exit with a failure when the app, PostgreSQL, or Garage is
unhealthy. Schedule the check and alert on a nonzero exit status. For a published
instance, also check its public HTTPS address from another network; a local
health check cannot detect a broken tunnel, DNS record, or certificate.

Admins can also open **Administration > Host** to see service status, free space
on the file-object disk, the latest completed local backup, and whether the
configured public address responds from their browser. The dashboard refreshes
once a minute. Browser reachability is not a substitute for testing from
mobile data or another network.

## Make a complete backup

The coordinated backup briefly stops the app so database metadata and object
bytes describe the same point in time. Existing data is left in place.

On Linux, pass a destination and optionally a separate mounted disk or share:

```bash
bash scripts/backup-all.sh backups /mnt/enderchest-backups
```

On Windows:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/backup-all.ps1 -CopyTo E:\EnderChestBackups
```

Without the second location, the backup stays under `backups/` on the host.
A custom local backup destination can be shown in the Host dashboard by setting
`ENDER_BACKUP_ROOT` in `docker/.env` to that absolute directory and restarting
the app. The app receives that directory read-only. The dashboard reads only
`backup-complete.json` markers, not backup contents. It does not report off-host
copies or verify that a backup can be restored.
A successful backup has `database.dump`, `storage/manifest.json`, object files,
and `backup-complete.json` with checksums. A failed backup has no completion
marker. Keep several generations off the host, and test restores separately.
The chosen storage folder and Docker volumes are live data, not backups.

## Dashboard updates and managed hosts

0.2.0 is prepared but unpublished; the public downloads remain 0.1.5. Initial
adoption requires authenticated, locally reviewed bootstrap tooling and proven
selected-daemon storage bindings. Missing tooling leaves manual mode intact.
See [updating.md](updating.md) for signing trust, Linux/Windows enable commands,
required seven-day policy, five-minute warning and recovery.

Once enabled, an administrator can approve compatible updates early; after seven
times 24 hours a compatible aged release installs automatically with the persisted
five-minute warning. There is no indefinite postpone. It updates every user of
the server and preserves the database and object disk locations (including SSD
metadata and HDD files). Managed setup/start/backup operations dispatch to the
registered worker and never rebuild stale source. Use the managed UUID backup and
isolated recovery instructions in that guide. Do not use the source replacement
procedure below on a managed host.

## Update an existing source/manual host

1. Record the current version and run a complete backup. Confirm its
   `backup-complete.json` exists and copy it off the host.
2. Download the newer complete bundle and check its SHA-256 against the
   `SHA256SUMS.txt` offered with that release.
3. Extract the bundle to a **temporary** folder. Review any customized Docker
   or Caddy configuration before copying the new bundle files over the installed
   directory. The bundle contains no `.env` files, uploaded objects, or volumes.
4. Copy the contents of the extracted `EnderChest-<version>` directory into the
   existing installation directory. Do not replace the installation directory
   itself; that directory holds the private configuration.
5. For a guided installation, run `bash setup.sh` on Linux or
   `Setup-EnderChest.cmd` on Windows. It reuses saved settings, rebuilds the app,
   and applies database migrations. For a manual installation, run the same
   `docker compose ... up -d --build --wait` command used for that host, including
   its install or publishing overlay when applicable.
   On the first update of an older guided installation, setup may ask you to
   record its storage identity. Verify that the original drive is mounted and
   its existing `objects` folder contains your Garage data, then run
   `bash setup.sh --adopt-storage` on Linux or
   `powershell -NoProfile -ExecutionPolicy Bypass -File scripts/setup-windows.ps1 -AdoptStorage`
   on Windows once. Setup requires the existing folders and never creates
   replacement storage while resuming. Later runs verify the saved identity
   against `objects/.enderchest-storage-id`; keep that marker with your storage.
6. Run the health check and test login, upload, and download. Published hosts
   should also test an invite link and a download from outside the home network.

If the new stack fails, inspect logs before changing stored data. Restoring a
database alone while keeping newer object storage can create mismatches. Use a
matching database and object backup together during a planned restore.

## Troubleshoot

| Symptom | Check |
| --- | --- |
| Setup cannot reach Docker | Start Docker Desktop or Docker Engine, then run `docker info` and `docker compose version`. On Linux, check your Docker group access. |
| Docker cannot mount the storage folder | On Docker Desktop for Linux, open Settings > Resources > File Sharing and add the selected drive or folder, especially for paths under `/media`. Apply the change, wait for Docker to restart, then rerun `bash setup.sh` from the **same installed folder**. Keep its `docker/.env`, Docker volumes, and object folder. On Windows, check File Sharing for the selected drive. |
| Docker cannot mount `docker/garage.toml` or another installer file | In Docker Desktop Settings > Resources > File Sharing, add the extracted EnderChest installation folder as well as the storage drive. Apply and restart Docker Desktop, then rerun setup from the same folder. |
| Removable storage drive is not mounted | Mount the drive at its original path before running setup. Do not let setup use an empty directory on the system disk in its place. |
| Storage identity is missing or different | Reconnect the original storage folder and keep `docker/.env.storage-identity` with this installation. Do not create a replacement marker or use adoption to bypass an existing identity mismatch. For an older guided installation without any saved identity, follow the one-time adoption step above after checking its original mounted data. |
| An unfinished storage-folder choice was rejected | Setup reopens a correction page or terminal prompt and keeps the saved administrator and server secrets. To change an unfinished choice explicitly, run `bash setup.sh --edit-pending` (add `--web` for an SSH-forwarded browser), or `powershell -NoProfile -ExecutionPolicy Bypass -File scripts/setup-windows.ps1 -EditPending`. Finalized `.env` files are never edited by this correction flow. |
| Setup rejects a folder inside the application source | Choose storage outside `public`, `app`, `docker`, and the other source directories. The default `enderchest-data` folder alongside them is supported. Old unfinished settings are checked again before startup and can be corrected without replacing credentials. |
| Older pending settings fail Docker configuration parsing | Storage correction preserves saved credentials, so it cannot repair a password serialized by an older installer. Before first startup, privately back up and remove only `docker/.env.pending` and `docker/.setup-storage-path.pending`, then rerun setup and reenter the account. Keep any finalized `docker/.env`, Docker volumes, and stored files. Setup refuses a fresh account setup when it finds an existing installation. |
| Windows pending settings contain an invalid storage path | Run `powershell -NoProfile -ExecutionPolicy Bypass -File scripts/setup-windows.ps1 -EditPending` to correct the folder while preserving the saved account and secrets. New choices reject reserved Windows names and characters. |
| App unavailable on localhost | Run the health check; inspect `docker compose ... ps` and logs. Check whether port 3000 is in use. |
| Login works locally but public link fails | Verify the tunnel or Caddy is running, DNS points to this host, HTTPS has no certificate warning, and `docker/.env.public` matches the published address. |
| Upload or download fails | Check free disk space on the object storage drive and Docker volume drive. Inspect app and Garage logs. |
| Backup failed | Check free space at the destination and Docker health. Keep the incomplete directory for diagnosis; rerun with a new timestamp. |

For the base stack, these commands show recent service logs without printing
environment secrets:

```bash
docker compose --env-file docker/.env -f docker/docker-compose.yml ps
docker compose --env-file docker/.env -f docker/docker-compose.yml logs --tail=100 app postgres garage
```

If a guided installation uses a storage folder, include
`-f docker/compose.install.yml` before `ps` or `logs`. Include the publishing
overlay when diagnosing Caddy. The base stack's cleanup service runs every minute. Never use
`down --volumes` on a host with user data.

For guided installations, saved infrastructure settings take precedence over
unrelated shell database/S3 variables across setup, publishing, backup and
recovery. Optional tuning, `ENDER_BACKUP_ROOT` and `COMPOSE_PROJECT_NAME` remain
supported overrides. Fresh setup inspects the selected project's actual volume
names and stops if any already exist. Manual configurations retain their normal
Compose environment overrides.
