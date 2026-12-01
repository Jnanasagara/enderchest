<img src="public/enderchest-mark.png" alt="EnderChest logo" width="64" height="64">

# EnderChest

**Your files, on your own server.**

EnderChest turns a computer or server into a private file drive you can open in
your browser. Upload documents and photos, organize them into folders, and
invite people you trust to create their own accounts. You choose where the
files are stored and who can use the server.

[Download EnderChest](https://enderchest.space/#download) · [Installation guide](https://enderchest.space/guide.html) · [Operations guide](docs/operations.md) · [Release notes](docs/releases/0.1.5.md)

Version **0.2.0 is prepared in source and unpublished**. Public downloads remain
0.1.5. Signed dashboard updates require a reviewed initial local bootstrap; this
checkout deliberately has no production keys or image digests. See the
[dashboard update and recovery guide](docs/updating.md) and
[prepared release notes](docs/releases/0.2.0.md). Managed updates affect every user
of the same host, preserve SSD database/HDD object locations, and automatically
install compatible releases after seven times 24 hours with a five-minute warning.

## What you can do

- Upload files, browse folders, and rename, move, copy or download your files.
- Search across your files and folders, or find something in Recent.
- Preview common images, PDFs and plain-text files in the browser.
- Restore items from Trash before they are permanently removed.
- Invite users, set their storage limits, and manage accounts as an administrator.
- Check service health, disk space and local backup status from the admin dashboard.

Each installation has its own accounts, database and file storage. The
EnderChest website provides the downloads and guides; your uploaded files live
on the machine running your installation.

## Before you install

You will need:

- A **Windows or Linux computer** with enough space for your files and Docker's
  database/storage metadata.
- **Docker running on that computer.** Use Docker Desktop on Windows, or Docker
  Engine with the Compose plugin on Linux.
- An internet connection for the first image downloads and application build.
- A new or empty folder for uploaded files.

Keep the host computer and Docker running whenever you want to access your
files. An asleep or powered-off host will be unavailable.

## Get started

Download the complete bundle from [enderchest.space](https://enderchest.space/#download)
and extract the whole archive. Keep its files together: the setup launcher needs
the application and Docker files beside it.

### Windows

1. Install Docker Desktop, open it, and wait for its engine to start.
2. Extract the Windows ZIP and open the extracted EnderChest folder.
3. Double-click **`Setup-EnderChest.cmd`**.

### Linux

1. Install Docker Engine and the Docker Compose plugin. Check that
   `docker info` and `docker compose version` work for your user.
2. Extract the Linux tar.gz bundle and open a terminal in the extracted folder.
3. Run:

   ```bash
   bash setup.sh
   ```

On a desktop, setup opens a local page. A headless server uses terminal prompts
with hidden password entry. Use `bash setup.sh --cli` to choose terminal setup,
or `bash setup.sh --web` with an SSH port forward for port 4400 to use a remote
browser. The web wizard is bound to localhost on the host.

### Finish the setup

The wizard asks for your first **administrator email and password**, then a
storage folder. Use a password of at least 12 characters with at least three of:
lowercase letters, uppercase letters, numbers and symbols. Setup generates the
remaining server secrets for you.

Keep the setup window open while Docker downloads, builds and starts the app.
The first run can take several minutes. When it reports that EnderChest is ready:

1. Open **[http://localhost:3000](http://localhost:3000)** on the host computer.
2. Sign in with the administrator account you just created.
3. Upload a file and try downloading it again.

Keep the extracted installation folder and its saved settings. Running the same
launcher again resumes a guided installation; it does not create a new account
or replace its stored data.

## Invite someone or access files remotely

The initial setup is available on the host computer. To make it reachable from
another device or outside your home, run the publishing launcher:

| Host | Start publishing |
| --- | --- |
| Windows | Double-click `Publish-EnderChest.cmd` |
| Linux | Run `bash publish.sh` from the installation folder |

You can use Tailscale Funnel, an existing HTTPS tunnel/reverse proxy, or your own
domain with Caddy. The [remote-access guide](docs/public-access.md) explains the
requirements and how to test the connection from another network.

Once the address works, open **Administration → Invitations** and create an
invitation. A local installation copies an invitation code; a published
installation can copy a full registration link. Each invited user signs in with
their own account and uses a browser to access the server.

`localhost` always means the device you are currently using. Opening
`localhost:3000` on your phone points at the phone, so use your host's configured
public HTTPS address for remote access.

## Where your data lives

| Data | Location in a guided installation |
| --- | --- |
| Uploaded file contents | `<chosen storage folder>/objects` |
| Accounts, folders and file records | PostgreSQL's persistent Docker volume |
| Garage storage metadata | Garage's persistent Docker volume |
| Private installation settings | `docker/.env` and related setup files |

Garage manages the contents of the `objects` folder. Use the web app to browse
and manage uploads, and keep the storage folder and Docker volumes intact.

**Back up both the database and file objects together.** The coordinated backup
scripts briefly pause the app and create a matching backup. Keep another copy
on a separate disk or machine, and test that you can restore it.

See [backups, recovery and updates](docs/operations.md) for the commands and
step-by-step instructions. Never run `docker compose down --volumes` on an
installation containing data you want to keep.

## Useful defaults

| Setting | Default |
| --- | --- |
| Maximum size of one upload | 50 MiB |
| Storage allocation for a new account | 10 GiB |
| Trash retention | 30 days |

Administrators can change a user's storage allocation in **Administration →
Storage limits**. Upload size, default allocation and retention are configurable
in the server settings. Items in Trash continue to use storage until they are
permanently deleted.

## Need help?

If setup stops, read the error in the setup window, check that Docker is running,
and rerun the launcher from the same installation folder. The
[troubleshooting guide](docs/operations.md#troubleshoot) covers busy ports,
storage permissions, missing drives and interrupted setup.

To report a problem, [open a GitHub issue](https://github.com/Jnanasagara/enderchest/issues)
with what you tried and the exact error. Keep passwords, tokens and `.env` files
out of the report.

## Technical reference

The sections below are for manual installations, existing S3 migrations and
API work. For a guided installation, use the setup/publishing launchers and
[operations guide](docs/operations.md) so the saved storage and public settings
stay together.

<details>
<summary>Manual Docker setup</summary>

Create the local environment file and replace every `replace_me` value:

```powershell
Copy-Item docker/env.example docker/.env
```

Start the stack from the repository root:

```powershell
docker compose --env-file docker/.env -f docker/docker-compose.yml up --build
```

The stack starts in dependency order:

1. PostgreSQL starts and passes its health check.
2. `migrate` applies each unapplied SQL file from `migrations/`.
3. Garage starts, creates its configured S3 key and bucket, and passes its health check.
4. `s3-init` configures narrow browser CORS for signed downloads.
5. The Next.js app starts at `http://localhost:3000`.

Sign in with the bootstrap administrator from `docker/.env`, open Administration,
create an invitation, and copy its link to a new user. The app and Garage S3 ports
bind to localhost in the local Compose stack; PostgreSQL is reachable only by
containers on the Compose network.

Applied migration filenames are recorded in the `schema_migrations` table.
Existing local databases created before migration tracking are baselined only
when the complete expected schema is present.
Garage's S3 API is available locally at `http://localhost:3900`. Its metadata
and object bytes live in separate persistent Docker volumes.
`S3_ENDPOINT`, `S3_PUBLIC_ENDPOINT`, `S3_BUCKET`, `S3_REGION`, and the S3 key
pair configure the app without tying its storage code to Garage. The public
endpoint is used only for short-lived signed download URLs. The
`GET /api/files/:id/presign` route checks the logged-in file owner and returns
a URL that expires after five minutes.

The local Compose file sets `SESSION_COOKIE_SECURE=false` so Postman can send
the session cookie over HTTP. Production deployment must set it to `true` and
serve EnderChest through HTTPS.

</details>

<details>
<summary>Authentication, security and upload settings</summary>

Password policy defaults to a minimum of 12 characters and requires at least
three of: lowercase, uppercase, number, symbol. Use `PASSWORD_MIN_LENGTH` and
`PASSWORD_MAX_LENGTH` to override the length bounds.

New and changed passwords use versioned scrypt hashes and compare the complete
password. Existing bcrypt hashes remain compatible. Change any legacy password
longer than 72 UTF-8 bytes to replace bcrypt's historically truncated hash.

Rate limits are enforced on login, registration, and invite creation. Tune the
limits with:

- `LOGIN_RATE_LIMIT_MAX`, `LOGIN_RATE_LIMIT_WINDOW_MS`, `LOGIN_RATE_LIMIT_BLOCK_MS`
- `REGISTER_RATE_LIMIT_MAX`, `REGISTER_RATE_LIMIT_WINDOW_MS`, `REGISTER_RATE_LIMIT_BLOCK_MS`
- `INVITE_RATE_LIMIT_MAX`, `INVITE_RATE_LIMIT_WINDOW_MS`, `INVITE_RATE_LIMIT_BLOCK_MS`

State-changing requests require a CSRF header when a session cookie is present.
After login, use the `csrf` cookie value for the `x-csrf-token` header.
`POST /api/auth/logout-all` clears sessions on every device.

Uploads reject payloads larger than `MAX_UPLOAD_BYTES` (default 50 MiB) and
enforce each user's quota. Files in Trash still count toward storage until
permanently deleted. A background cleanup task in both local and published stacks
removes trash older than `TRASH_RETENTION_DAYS` (default 30). Logical deletion and
a durable object-removal queue commit together. Storage outages leave queued
bytes to retry, rather than restoring metadata for bytes already removed.

</details>

<details>
<summary>Compose commands and manual HTTPS deployment</summary>

The base Compose examples below are for manually configured installations.
For a guided host, use its launchers or include the installation and publishing
overlays described in the operations guide.

## Useful Commands

Check service state:

```powershell
docker compose --env-file docker/.env -f docker/docker-compose.yml ps
```

Stop the stack without deleting stored data:

```powershell
docker compose --env-file docker/.env -f docker/docker-compose.yml down
```

Do not use `down --volumes` on an installation containing user data.

## Production Deployment

Use the guided publishing flow in [Publishing an instance](docs/public-access.md)
for new installations. Its public settings live in `docker/.env.public` so
generated database and storage credentials are not rewritten. Rerunning the
guided setup launcher retains its published mode and selected storage folder.

Point `DOMAIN` and `S3_PUBLIC_DOMAIN` at the server, and set a random
`MAINTENANCE_TOKEN` (at least 32 characters) in `docker/.env`. The S3 domain
must be a distinct origin from the app domain for signed downloads. Then
start the HTTPS overlay. If you used the guided installer, include
`-f docker/compose.install.yml` before the production overlay so uploaded
objects remain on the storage folder you selected:

```bash
docker compose --env-file docker/.env -f docker/docker-compose.yml -f docker/compose.production.yml up -d --build
```

Caddy serves HTTPS for both domains and renews certificates. Allow inbound TCP
80 and 443. The S3 API key is scoped to the EnderChest bucket; only signed GET
URLs are handed to browsers. `S3_CORS_ORIGINS` is set to the app origin in the
production overlay, without granting general cross-origin access.
The application sets secure cookies in this stack. Back up both PostgreSQL and
Garage together while uploads are paused. Keep copies off the host. Monitor the
container health checks and logs. Set filesystem locations for Docker's named
volumes on suitable disks for your server before storing important data.
The bundled Garage is a single node, so the persistent volumes and off-host
backups are essential; use a multi-node Garage layout where redundancy is needed.

</details>

<details>
<summary>Move existing S3 objects to Garage</summary>

Do not delete or reset the old S3 service or its Docker volume. Back up both the
database and object bucket, stop writes to the old app, then start Garage with
`docker compose --env-file docker/.env -f docker/docker-compose.yml up -d garage`.
The app should remain stopped until migration verification succeeds.

Set `SOURCE_S3_ENDPOINT`, `SOURCE_S3_REGION`, `SOURCE_S3_BUCKET`,
`SOURCE_S3_ACCESS_KEY_ID`, and `SOURCE_S3_SECRET_ACCESS_KEY` for the old S3
server. If migrating from the previous local MinIO stack, its endpoint is
`http://localhost:9000` and its region is `us-east-1`. On the host, override
`S3_ENDPOINT` to `http://localhost:3900`, then run:

```bash
node --env-file=docker/.env scripts/migrate-s3.mjs
node --env-file=docker/.env scripts/migrate-s3.mjs --verify
```

The script copies every object and its S3 metadata, preserves every key,
compares SHA-256 hashes, and refuses to overwrite different destination bytes.
It never deletes a source object. After verification, start the new app with
`docker compose --env-file docker/.env -f docker/docker-compose.yml up -d --build`.
Keep the old volume until a separate retention decision. Database metadata
requires no conversion.

For a local signed-download and CORS smoke test, set `S3_ENDPOINT` to
`http://localhost:3900` in the shell and run `npm run test:s3`.

</details>

<details>
<summary>Database behavior, backup commands and recovery drills</summary>

The first startup creates an administrator only when no admin account exists.
Set `BOOTSTRAP_ADMIN_EMAIL` and `BOOTSTRAP_ADMIN_PASSWORD` in `docker/.env`
before starting a fresh installation. Later startups skip the bootstrap once an
admin exists.

Every user receives a quota row. `DEFAULT_QUOTA_BYTES` controls the allocation
for newly registered users and defaults to 10 GiB.

Files and folders use soft deletion. Trashing a folder recursively trashes its
descendant folders and contained files. Active names must be unique within the
same parent folder, while names belonging only to trashed items may be reused.

On Linux, make one coordinated, checksummed database-and-object backup:

```bash
bash scripts/backup-all.sh backups /mnt/enderchest-backups
```

The second argument is optional. It copies the complete backup to a separate
mounted disk or share. The older `backup-db.sh` and `backup-storage.sh` scripts
remain available for individual manual exports, but they do not stop writes or
create a matching pair.

Restore both backups only during a maintenance window with the app stopped.
Restore objects into a fresh Garage bucket when rebuilding a server:

```bash
docker compose --env-file docker/.env -f docker/docker-compose.yml stop app
sh docker/scripts/restore-db.sh backups/enderchest-<timestamp>.dump
sh docker/scripts/restore-storage.sh backups/storage-<timestamp>
docker compose --env-file docker/.env -f docker/docker-compose.yml start app
```

On Windows, create one coordinated, checksummed database-and-object backup:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/backup-all.ps1 -CopyTo E:\EnderChestBackups
```

`-CopyTo` should point to a separate disk or off-host mounted share. Confirm that
copies actually arrive there and keep more than one generation. Schedule the
command in Task Scheduler during a quiet period; it pauses app writes while the
database and Garage are captured. A backup is complete only when
`backup-complete.json` exists. Do not put backups in a public web directory.

Test a backup without touching live volumes:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/recovery-drill.ps1 -BackupPath backups\enderchest-<timestamp>
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/health-check.ps1
```

On Linux, use `bash scripts/health-check.sh` for the same service checks.

The drill checks backup hashes, restores into fresh `enderchest-recovery` Docker
volumes, verifies every database file against Garage, restarts Garage, and
verifies again. It refuses to reuse recovery volumes; choose a new `-Project`
name for a later drill. The recovered app is available only on
`http://localhost:3002`. The drill leaves its volumes intact for inspection.
`health-check.ps1` exits nonzero when the live app, PostgreSQL, or Garage is
unhealthy, so a scheduler or monitoring agent can alert on failure. Run it
periodically and review Docker logs when it fails.

</details>

<details>
<summary>Administrator API reference and integration tests</summary>

Admin APIs require a session cookie and the CSRF header (`x-csrf-token`).

- `GET /api/admin/users` lists users.
- `PATCH /api/admin/users` updates status (`active` or `disabled`) and/or admin role.
- `DELETE /api/admin/users` deletes a user and all dependent data.
- `GET /api/admin/quotas` lists allocated and used bytes per user.
- `PATCH /api/admin/quotas` updates a user quota.
- `GET /api/admin/audit` lists recent audit entries.
- `POST /api/admin/invite` creates an invite; use `INVITE_DEFAULT_EXPIRES_HOURS` for defaults.
- `PATCH /api/admin/invite` revokes an unused invite.
- `DELETE /api/admin/invite` deletes an unused invite.

Admin actions are recorded in `audit_logs`. The last admin cannot be suspended,
demoted, or deleted.

`POST /api/maintenance/cleanup` requires `Authorization: Bearer <MAINTENANCE_TOKEN>`;
the Compose cleanup service calls it every minute. Each call logically removes
at most 100 old files, removes empty deleted folders, and retries up to 100 queued
object deletions. The token is never exposed to users.

### Admin API tests

Start the stack, then run:

```bash
TEST_BASE_URL=http://localhost:3000 \
TEST_ADMIN_EMAIL=admin@example.com \
TEST_ADMIN_PASSWORD=replace_me_with_a_long_password \
npm run test:admin
```

Run the tests inside the app container with a temporary administrator. Avoid
loading guided Compose credentials directly with Node's dotenv parser: Compose
and Node handle escaped dollar signs differently. The
runner removes that account afterward:

```bash
docker compose --env-file docker/.env -f docker/docker-compose.yml exec -T app node tests/run-integration.mjs
```

</details>

## Working on EnderChest

The application uses Next.js and React, PostgreSQL for accounts and file
records, and Garage for S3-compatible object storage. Docker Compose runs the
services together.

The product website lives in `site/` and deploys separately from personal
EnderChest servers. If you change the app, run `npm run build:release` before
publishing new download assets. See [the website README](site/README.md) for
its deployment instructions.
