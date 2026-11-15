# Third audit — code, installation and delivered downloads

Checked on 15 November 2026. This pass records seven remaining findings. It
does not change application code, installers or release archives. The fixes
from the earlier passes remain in the local working tree.

## 1. P1 — The live website still delivers the older application

The [public ZIP](https://enderchest.space/downloads/EnderChest-0.1.4.zip) was
downloaded for inspection without executing its application or scripts. Its
SHA-256 matches the website's [published checksum](https://enderchest.space/downloads/SHA256SUMS.txt):

```text
3f25643e6bfd036ffcb22b1d55fafb3cce19a720d79e1e8b6e772c354e08c7c0
```

The live archive has 125 files; the local fixed archive has 171. Forty shared
files differ, and 46 local files are missing from the live ZIP. The live archive
lacks migration 009, the durable object-deletion helper, the storage transaction
helper, the replacement password-hash helper, and the cleanup runner. It still
contains the previous Windows/Linux setup scripts and authentication/storage
implementations. Rebuilding the local archive has therefore not delivered the
earlier fixes to people installing from the website.

The live lockfile pins Next.js 16.3.6, compared with 16.4.6 locally. A fresh
`npm audit --package-lock-only --ignore-scripts --json` against the public
download's package files reports **12 vulnerabilities: 1 critical, 3 high,
8 moderate**. The current local lockfile reports zero. These are npm's reported
dependency findings; this audit does not claim that every advisory is
exploitable through EnderChest.

**Required correction:** resolve the remaining release blockers, rebuild the
release, deploy the product site's download assets, then fetch the public
archives again and verify their checksums and contents. A new versioned release
would make it easier to distinguish corrected downloads from existing 0.1.4
copies.

Evidence: `tmp/third-live-comparison.json`, `tmp/third-live-release.zip`,
`tmp/third-live-dependencies/audit.json`, `tmp/third-local-audit.json`.

## 2. P2 — Invalid Windows folder names can trap unfinished setup

`scripts/setup-wizard-core.mjs:15` accepts absolute drive paths without checking
illegal Windows filename characters. Paths containing `?`, `|`, or `<` pass its
normalization. Later, `Get-ComposeStorageRoot` in
`scripts/setup-windows.ps1:30` rejects them while obtaining the Windows full path.
That call is outside the storage-correction catch at line 217.

Copied, unchanged launcher scripts were tested with synthetic pending settings.
All three invalid names exited with a storage-configuration error. Retrying
with `-EditPending` also exited before reopening the wizard because that branch
calls the same failing configuration parser at line 211. A normal folder passed
the control run. No real installation configuration was used.

**Required correction:** reject invalid Windows path components in the wizard
and provide a pending-edit recovery path that does not first require the invalid
path to pass the normal mount parser. Preserve the saved account and secrets.

Evidence: `tmp/third-path-results.json`, `tmp/third-path-repro.mjs`.

## 3. P2 — Shell settings can override the guided S3 configuration

The environment-clearing lists in `setup.sh:23` and
`scripts/setup-windows.ps1:186` do not include `S3_ENDPOINT` or
`S3_PUBLIC_ENDPOINT`. Compose reads both from the shell before the generated env
file. The generated settings can consequently be displaced by values from
another project or a machine/user environment variable.

The actual Windows launcher was run with a mocked Docker lifecycle and real
`docker compose config` evaluation. With a synthetic shell value of
`S3_ENDPOINT=http://127.0.0.1:65534`, the effective app and `s3-init` endpoint was
that unreachable address. An unrelated `S3_PUBLIC_ENDPOINT` also replaced the
local signed-download endpoint. Thus guided setup can fail during initialization
or produce broken links despite correct saved settings. This probe verified the
effective configuration; it did not start services using those incorrect values.

**Required correction:** make guided configuration authoritative for the
settings the wizard owns, while retaining explicitly supported custom settings.
Apply the same policy to validation and startup.

Evidence: `tmp/third-environment-result.json`, `tmp/third-environment-repro.mjs`.

## 4. P2 — Existing-volume protection assumes the default Compose project

`scripts/setup-windows.ps1:68` and `setup.sh:36` look for hard-coded
`docker_enderchest_*` volume names. An inherited `COMPOSE_PROJECT_NAME` changes
the actual names but is neither cleared nor incorporated into that check.

In a synthetic launcher run, Docker discovery reported an existing
`audit-custom_enderchest_postgres_data` volume and the shell selected project
`audit-custom`. Real Compose configuration resolved exactly that volume name.
The launcher's guard nevertheless proceeded to the mocked `up` operation.
No real existing volume was created, mounted, or modified by this probe.

The consequence is unintended reuse of existing metadata instead of the promised
fresh-install refusal. It can also lead to database/storage credential mismatch
after the wizard generates new secrets. Destructive modification was not tested
or claimed.

**Required correction:** determine the effective project and actual persistent
volume names before promotion/startup and refuse an existing installation, or
explicitly pin and validate the supported project namespace.

Evidence: the same environment result records project and resolved volume name.

## 5. P2 — Linux setup continues after Docker discovery fails

The container and volume checks in `setup.sh:27` use process substitutions:

```bash
done < <(docker ps -a --format '{{.Names}}')
done < <(docker volume ls --format '{{.Name}}')
```

Failures in these child commands do not fail the parent `while` loop, even with
`set -e`. Both failure cases were reproduced under Linux in a disposable Node
container using the actual launcher and a Docker shim. Injected discovery exit
23 still reached the mocked `up` operation and returned success. A transient
inspection failure can therefore bypass the preflight protection.

**Required correction:** capture discovery output with an explicit exit-status
check before iterating. Stop setup when the existing installation cannot be
reliably inspected.

Evidence: `tmp/third-discovery.log`; the shim did not control a Docker daemon.

## 6. P2 — Search silently hides results beyond its fixed limits

`app/api/library/route.ts:13` limits files to 200 and line 14 limits folders to
100. The response supplies no cursor, total, or truncation flag. The drive UI
displays these returned arrays as the search results and offers no next page.

A real disposable PostgreSQL schema contained 201 matching files and 101
matching folders. The ordinary folder listing returned all of them. Search
returned only 200 files and 100 folders. Supplying `offset=200` returned the same
page because it is ignored. Files were represented by synthetic zero-byte
metadata; no user objects were accessed.

**Required correction:** add bounded pagination and matching UI controls, and
indicate when more results exist. Keep the deliberate Recent-view limit
separate from complete search behavior.

Evidence: `tmp/third-core-results.json`, `tmp/third-core-probes.mjs`.

## 7. P3 — Several routes still send malformed IDs to PostgreSQL

The same real-database probe sent `bad-id` to folder listing, quota updates and
invitation deletion. Folder listing returned HTTP 500. Quota and invitation
handlers threw PostgreSQL `22P02` outside a route-level catch, which becomes a
server error through Next.js. These are invalid requests and should receive a
controlled 400 response, as the recently corrected upload/copy paths do.

Affected checks include `app/api/folders/route.ts:22`,
`app/api/admin/quotas/route.ts:71`, and
`app/api/admin/invite/route.ts:164` / `:221`.

**Required correction:** consistently validate UUID types and shape before SQL,
and handle unexpected database failures at the route boundary. No authorization
bypass or data corruption was observed in these probes.

## Checks that passed in this pass

- Unit/component suite: 41 passed.
- Storage/account/auth regression suites against disposable PostgreSQL: 27 passed.
- Windows setup suite: 16 passed; 8 Linux-only tests skipped.
- Fresh local ZIP extraction: its bundled Compose configuration initialized new
  PostgreSQL and Garage volumes, applied migrations, created the administrator,
  and passed health checks. The complete long/punctuation password succeeded;
  a changed suffix failed.
- That installation passed all 6 API/security acceptance tests and the desktop/
  mobile browser flow, including Unicode filenames.
- The isolated bundle test used the previously verified matching application
  image. Only its test harness was adjusted to select that image, avoid a
  redundant build, reset fixed container names, and use separate ports. It did
  not exercise the top-level launcher against the real existing installation.
- TypeScript passed. ESLint reported zero errors and the existing six warnings.
  Logs: `tmp/third-types.log` and `tmp/third-lint.log`.
- The local lockfile's fresh npm audit reports zero vulnerabilities.

Normal-flow regression success does not cover the new failure scenarios above.
The actual public website and ZIP were fetched; no public deployment or DNS
change was made. Test stacks and databases were disposable, and the original
installation's containers, configuration and stored data were left untouched.
