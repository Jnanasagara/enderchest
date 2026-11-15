# EnderChest audit fixes implementation plan

**Goal:** Correct EC-01 through EC-15 from `docs/audit-2026-11-14.md`, preserving existing user changes and stored data.

**Architecture:** Retain Next.js, PostgreSQL, Garage, and the guided Docker installation. Serialize storage changes with the existing per-user quota lock. Commit logical deletions and a durable object-deletion queue together, then remove object bytes through an idempotent retry worker. Use versioned scrypt hashes for newly set passwords while verifying existing bcrypt hashes.

**Execution:** Native implementation in the current checkout on `codex/audit-fixes`, followed by independent review. Existing uncommitted installer edits are part of the audited baseline and must be retained. The user's instruction to start fixing authorizes execution of this plan; no additional design approval is needed.

**Global constraints:** Do not reset real Docker volumes or modify real accounts/files. Use isolated test projects and synthetic credentials. Read installed Next documentation before changes. Add failing behavioral regressions before fixes. Rebuild downloadable bundles after verification. Do not commit unrelated existing files.

## Tasks

- [x] 1. Setup reliability (EC-01/02/03): round-trip quoted configuration through Compose; permit editing incomplete setup; persist storage identity and fail safely when an existing storage location disappears. Test Windows launcher behavior with mocked Docker and native Linux behavior in a test container.
- [x] 2. Filename handling (EC-08/09): preserve UTF-8 multipart names and generate ASCII-safe Content-Disposition fallbacks. Exercise actual parsers and response streams.
- [x] 3. Accounts (EC-10/11/12/13): validate roles, serialize administrator changes, preserve an active admin, use versioned scrypt for new passwords with legacy bcrypt compatibility. Test actual PostgreSQL concurrency and password hashing.
- [x] 4. Storage integrity (EC-04/05/06/07): fix accounting migration; add durable object deletion; consistently lock storage mutations; bound recursive traversals. Test SQL migration, deletion failure/retry, opposing moves, and folder-trash races with a real isolated database.
- [x] 5. Browser state (EC-14/15): keep refresh results tied to current navigation; isolate Trash/Recent fetching; recover deleted current folders. Test actual browser navigation with delayed uploads and deletion through search.
- [x] 6. Verify and package: run build/lint/unit/setup/API/security/UI suites, fresh-install and recovery checks against isolated Docker resources; independent review; fix review findings; rebuild ZIP/tar/checksums; record results and limitations.

## Review focus

- A failed object deletion must leave a durable retry without restoring metadata for missing bytes.
- All folder lifecycle and administrator changes must use the same serialization boundary as competing operations.
- Retry/setup recovery must never replace an established instance's credentials or initialize replacement storage.
- Legacy bcrypt accounts must remain usable; long newly set passwords must compare in full.
- Navigation during mutations must never mix a displayed listing and the active destination folder.

Progress and verification evidence: `tmp/audit-fixes-progress.md`.
