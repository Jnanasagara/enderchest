# Third audit fixes implementation plan

> **For agentic workers:** Use superpowers:executing-plans or scoped parallel implementation with regression tests.

**Goal:** Correct the seven findings in `docs/third-pass-audit-2026-11-15.md`, including the public download delivery.

**Architecture:** Keep current storage/authentication invariants and installation identity. Validate setup inputs before saving, inspect effective persistent resources before starting, paginate complete searches, and reject malformed API IDs before SQL. Rebuild and verify source archives before publishing them through the existing site deployment.

**Tech stack:** Next.js 16.4.6, React, PostgreSQL 16, Garage, Docker Compose, Node.js, PowerShell and Bash.

## Constraints and review focus

- Preserve all existing working-tree changes and real installation data.
- Use disposable test projects only; do not start the original installation.
- Keep valid Windows Unicode/punctuation paths and pending credentials supported.
- Stop startup on failed resource inspection or conflicting persistent resources.
- Search pages must have deterministic ordering, no omissions and visible continuation.
- Authenticate before validating protected API requests; use controlled 400 responses.
- Public artifacts must match verified source, contain no private configuration, and pass a registry dependency audit.

## Tasks

- [x] Installer: add failing path/recovery, environment, namespace and discovery regressions; correct Windows/Linux launchers and wizard validation; run both platform suites.
- [x] Search: add failing real-database pagination and component navigation tests; implement bounded deterministic pages and UI controls while retaining Recent behavior.
- [x] API validation: add failing malformed UUID tests for folder, quota and invite routes; apply existing UUID conventions and controlled error handling.
- [x] Review and verify: run unit, PostgreSQL, setup, operations, TypeScript, lint, Docker installation and browser acceptance checks.
- [ ] Release: identify current hosting path, build corrected archives, check source/checksums/private exclusions, publish through existing authorized deployment, then fetch live artifacts and verify their contents and dependency audit.

Deployment is explicitly authorized by the user's request to fix the urgent live-download issue. If deployment access is unavailable, finish and verify all local work and identify the exact remaining external prerequisite without claiming the public release is fixed.

## Execution rulings

- Existing codex/audit-fixes workspace retained because it holds all previously authorized fixes; no resets or new checkout risk losing those changes.
- User explicitly requested fixing the urgent live downloads, authorizing publication through the existing main-to-Vercel integration after verification. No new hosting account or DNS change is needed.
- Release 0.1.5 plus redirects replaces old publicly downloaded code while giving users a distinct corrected version.
- Real-engine checks exposed Compose config dollar escaping and real-browser checks exposed mobile search minimum width; both are included because they affect the requested setup/search flows.
