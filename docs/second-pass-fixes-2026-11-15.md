# Second codebase audit and fixes — 15 November 2026

This pass reviews the installation, authentication, storage, account UI, backup,
recovery, and release paths again after the first pass. The original findings
remain in [the first audit](audit-2026-11-14.md) and [first-pass fix report](fixes-2026-11-15.md).

## Additional defects corrected

| Area | Confirmed problem | Correction |
| --- | --- | --- |
| Multipart uploads | A binary part without a filename could throw inside Busboy's event handler and terminate the Node process. | Validate the filename inside the callback and reject/drain invalid parts. A subprocess regression checks that the process survives. |
| Upload destinations | Invalid UUIDs reached PostgreSQL instead of being rejected during staging. | Validate the destination UUID before recording a write intent or querying metadata. |
| Empty files | The empty-object S3 branch ignored an opened staging stream, leaving its file descriptor unclosed. | Avoid opening that stream for empty uploads and destroy unused streams in the storage helper. |
| File copying | A non-string copy name threw during trimming; the previous loose ID check accepted invalid UUIDs. | Validate name types and canonical UUID shape before database access. |
| Write intents | Quota rejection, missing sources, and metadata errors before an S3 attempt could leave deletion intents for objects that were never written. | Clear known-unattempted intents under the writer lock after rollback, including error paths. Preserve intents whenever a storage attempt has an uncertain result. |
| Object cleanup | Cleanup held skipped writers' queue-row locks while deleting unrelated objects over S3, blocking an upload's commit. | Commit each queue item separately and release skipped writers promptly. A real PostgreSQL concurrency test gates the unrelated S3 operation. |
| Cleanup reporting | A later database failure returned zero even after earlier deletions had committed. | Return the accumulated committed count after rolling back the failed transaction. |
| Session cookies | Malformed session IDs caused PostgreSQL UUID errors in authentication and logout paths. | Reject invalid session UUIDs before SQL. |
| Password changes | Concurrent changes could both succeed using the same old password; password updates and session revocation were separate operations. | Recheck the verified hash under the user-row lock and commit the hash change and revocation in one transaction. |
| Login races | A login already verifying an old password could create a fresh session after a password change, or finish after suspension. | Recheck the current hash and active status under the same user lock before issuing the session. Session writes use the existing transaction client. |
| Quota editing | An empty allocation field became numeric zero. | Reject blank input while retaining explicitly entered zero. |
| Admin reads | Older reads could overwrite mutation results; a completing action could refresh a tab the administrator had left and suppress the visible tab's data. | Ignore superseded reads and refresh the currently active tab after mutations. |
| Registration retry | A successful registration followed by a failed login retried registration using an already-consumed invitation. | Retain the successful registration state and retry sign-in directly, with matching form text. |
| Storage selection | Guided setup accepted storage below source/public directories, including pending choices saved by an older installer. | Reject those locations on submission and before pending promotion on Windows and Linux. Keep the default sibling `enderchest-data` directory supported. Preserve saved credentials during correction. |
| Private release data | Custom nested Garage `objects` directories and dated backup generations could enter release archives or the Docker context. | Exclude those data directories at every depth while retaining ordinary source files. Scratch release tests check private sentinels are absent. |
| Release commands | The source download omitted the release builder needed by its own npm command and operations tests. | Include `scripts/build-release.mjs` in the source archive. |
| Linux backup | A failed restart of the app stopped for backup could still exit successfully. | Propagate restart failure and suppress the successful completion message. |
| Windows backup | Full temporary database dumps accumulated inside PostgreSQL's container after success or failure. | Remove the exact temporary dump in `finally`, and discover the PostgreSQL container through Compose. |
| Recovery isolation | An already-used Compose project name could target existing services. | Refuse any project with existing containers before changing services, alongside the existing volume guards. |
| Older backups | Recovery started current application code without migrating the restored schema. | Run current migrations against the restored database before starting the app. |
| Recovery readiness | Verification ran immediately after a Garage restart. | Wait for Garage health before verifying object bytes again. |

The TypeScript project also excludes disposable `tmp`, `temp`, and `backups`
fixtures so generated audit files do not become application build inputs.

## Verification

| Check | Result |
| --- | --- |
| `npm run test:unit` | 41 passed |
| PostgreSQL storage/account/auth regression suites | 27 passed, using a disposable PostgreSQL 16 database |
| `npm run test:operations` | 8 passed; actual copied shell/PowerShell scripts, synthetic filesystem fixtures, mocked Docker boundaries, and real release archive construction |
| `npm run test:setup` on Windows | 16 passed, 8 Linux-only tests skipped |
| Linux setup tests in `node:22-bookworm` | 8 passed, 8 Windows-only tests skipped |
| `npx tsc --noEmit` | Passed |
| `npm run lint` | 0 errors; 6 existing unused-import/image warnings |
| `npm audit --json` against the npm registry | 0 reported vulnerabilities |
| Production Docker rebuild and Compose health wait | Passed |
| API/security acceptance against the rebuilt isolated installation | 6 passed |
| Browser acceptance against the rebuilt installation | Passed, including desktop/mobile and Unicode filenames |
| Actual stock recovery script with PostgreSQL and Garage | Passed: a synthetic migration-008 backup restored 4 objects, applied migration 009, verified all bytes before/after Garage restart, and passed app health and administrator login |
| ZIP/tar release contents and SHA-256 checksums | 171 files matched each other and current source; private configuration/storage paths absent |

Regression reproductions were run before their fixes. The final recovery check
used an installation fixture with a separate image name and Compose project;
only its temporary copy of the recovery Compose file selected the audit image.
The test harness explicitly loaded Windows PowerShell's standard utility module
to avoid the runner's inherited module-path conflict. The production recovery
script itself was executed unchanged.

## Scope and delivery

The ZIP and tar downloads under `site/downloads/` are rebuilt from this source
with updated checksums. Changes remain local and uncommitted. No deployment,
public publishing, or Git push was performed. Real installation containers,
credentials, volumes, and files were not used for testing. Disposable runtime
resources are removed after verification; diagnostic artifacts remain in the
ignored audit directories.

These checks cover the concrete failures found in this pass. They do not prove
that every possible defect is absent. Public DNS/tunnel access from an outside
network, actual removable-drive disconnects, and real off-host backup media were
not exercised in this pass.
