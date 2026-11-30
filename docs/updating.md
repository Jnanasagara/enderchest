# Dashboard updates (prepared for 0.2.0)

Version 0.2.0 is prepared in source and **has not been published**. The website's
0.1.5 downloads remain unchanged. This checkout contains no production signing
keys, trusted bootstrap descriptor or invented image digests. Until the owner
publishes and reviews the signed release tooling, dashboard updates remain
unavailable and existing source installations use the manual procedure in
[operations.md](operations.md).

## Initial local adoption

The first transition is an explicit host-administrator operation. Obtain the
complete signed bundle from the immutable version release. Independently verify
the maintainer's Ed25519 public SPKI PEM fingerprint through a trusted channel;
a key delivered with an untrusted download cannot establish its own trust.
Verify the detached signature of the exact `SHA256SUMS.txt` bytes, then every
listed SHA-256, including both archives and the bootstrap descriptor/worker pin.
Review the installation scripts and the descriptor's three fixed GHCR digests,
public keys, feed URLs and complete ordered SQL inventory. The signed bundle
places `bootstrap-release.json` and `bootstrap-worker-image` in `docker/`.
Never insert example digests or download a replacement trust key automatically.

Keep the original settings and verified backup. In the existing installation,
a local administrator supplies `docker/.bootstrap-layout.json`: reviewed evidence
for the **selected local Linux daemon**, its Engine ID, active storage backend,
effective daemon arguments/configuration with SHA-256, and full active mount
layout including nested image/snapshot/content/staging stores. Windows also
requires verified Docker Desktop VM evidence and an IANA host timezone; setting
`desktopVmVerified` alone proves nothing. The launcher reports unavailable/manual
when binding ownership/layout cannot be established under ordinary permissions.
Do not switch Docker contexts, reconfigure storage, enter the VM, or create a
replacement storage folder to make validation pass. See the validation contract
in `scripts/bootstrap-layout.mjs` and `scripts/bootstrap-policy.mjs` for required
fields; those values must come from locally reviewed facts.

After reviewing the seven-day policy and exclusive-writer requirement, run:

```bash
bash scripts/enable-updates.sh enable --accept-seven-day-policy-and-exclusive-writers
```

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/enable-updates.ps1 -Operation enable -TimeZone Asia/Kolkata -AcceptSevenDayPolicyAndExclusiveWriters
```

This preserves the original database and object mounts, settings, identities,
project labels and public address, records the original containers, and makes a
verified backup before activating the managed application. A database on SSD and
file objects on HDD stay on those same disks. Adoption moves neither dataset.
Unknown or interrupted states remain held for local inspection. The app and
gateway never receive the Docker socket or private controller journal.

## Subsequent server updates

An administrator can check for releases and approve a compatible version in
**Administration > Host > Updates**. This updates the server for **every user
of that host**, including users connected from other computers. It is not a
per-browser installation. Keep Docker and the host running.

A compatible release becomes mandatory seven times 24 hours after its signed
UTC publication timestamp. A newer publication does not reset an older deadline,
and an automatic target must itself be seven days old. Before an automatic
installation, a persisted five-minute warning is visible to users. There is no
indefinite postpone control. Offline hosts evaluate overdue releases on return;
they still receive the five-minute warning. Unsafe prerequisites cause bounded
hourly retries, never permission to bypass a backup or disk identity check.

The controller verifies the signed complete catalog and immutable digest, drains
writers through the gateway, stops the registered app/cleanup, makes and verifies
a database/object/configuration backup, checks the signed image-local SQL
inventory, migrates, starts and checks the target, then commits its selection.
Public Garage writes are blocked. Missing credentials, unverified feeds, storage
changes, low space and ambiguous interruptions keep updating unavailable or
maintenance closed. A page reload does not create another update job.

Managed health, start and backups dispatch to the registered worker and retain
its image selection; they do not rebuild stale source. For local operations use
`enable-updates.sh check|health|start|backup` (PowerShell `-Operation` equivalents).
A managed public-address change requires reviewed local re-registration. Do not
copy a new source bundle over an active managed installation to update it.

## Recovery

Retain backups and copy verified generations off host. Managed backups use a
UUID directory containing `database.dump`, `storage/`, copied `config/`, and the
checksum-bound `completion.json`. A Host dashboard marker is only a summary.
After migration starts, the updater cannot safely rewind the schema automatically.
Maintenance may remain closed with a recovery-required status; keep the private
journal and original containers as evidence. Do not delete the marker or queue,
edit the image selection, rerun migrations blindly, prune volumes, or restore
over the live database.

Use the exact verified backup UUID for an isolated restore drill:

```bash
bash scripts/enable-updates.sh recovery-image <backup-UUID>
bash scripts/enable-updates.sh recovery <backup-UUID>
```

```powershell
powershell -File scripts/enable-updates.ps1 -Operation recovery -RecoveryJob <backup-UUID>
```

Recovery verifies the complete archive and previous immutable application image,
creates a fresh uniquely named project with separate storage and an ephemeral
local application port, and leaves it for inspection. Review that drill and make
an explicit local recovery decision. It never automatically overwrites live data.

## Maintainer publication and signing

`release.yml` runs **only by workflow_dispatch on main**, in the
`enderchest-release` environment. Configure required reviewers, prevent self
review, restrict deployment to main, and protect the workflow/source branch.
GitHub environment protection is an owner configuration prerequisite, not something
YAML can create. Ordinary commits and validation runs cannot publish a catalog or
upgrade a host. No release workflow has been executed for this prepared version.

Configure these protected environment values:

- Secret `ENDER_RELEASE_PRIVATE_KEY`: existing Ed25519 PKCS8 private PEM, supplied
  only to validation/signing steps through environment input. Never commit it,
  write it to the checkout, bundle it, pass it as a build argument or print it.
- Variable `ENDER_RELEASE_PUBLIC_KEYS`: JSON dictionary of manually reviewed
  key IDs to Ed25519 SPKI public PEMs. `ENDER_RELEASE_KEY_ID` selects its signer.
- `ENDER_HISTORY_CATALOG_URL`, `ENDER_HISTORY_SIGNATURE_URL`: immutable prior
  version's complete catalog and signature HTTPS asset URLs.
- `ENDER_HISTORY_SHA256`: independently reviewed SHA-256 of those exact prior
  catalog bytes. It must also match the current stable feed, preventing an old
  history selection. After promotion, update these three history values to the
  newly published immutable version for the next release.
- GitHub's job `GITHUB_TOKEN` needs contents/packages write. The repository and
  GHCR package must be public and permit Actions publication. Missing credentials
  or public retrieval fail the workflow; no fallback digest or key exists.

Before the first publication, the maintainer manually establishes trust, reviews
and signs a genesis catalog with `{"format":1,"channel":"stable","releases":[]}`,
retains it and its signature at immutable HTTPS URLs, and creates a dedicated
`updates-stable` branch containing those same signed bytes. Set the history pin
and URLs accordingly. Use the following one-time owner runbook **outside this development task** after
provisioning the existing signing secret and reviewing `TRUSTED_KEYS.json` and
`KEY_ID`. These commands create public state and require the owner's publication
authorization; they have not been run here:

```bash
releaseWork=$(mktemp -d)
printf '%s\n' '{"format":1,"channel":"stable","releases":[]}' > "$releaseWork/catalog.json"
# ENDER_RELEASE_PRIVATE_KEY is supplied securely by the owner; never echoed.
node scripts/sign-update-catalog.mjs "$releaseWork/catalog.json" "$releaseWork/catalog.sig.json" TRUSTED_KEYS.json "$KEY_ID"
sha256sum "$releaseWork/catalog.json"
# Retain the exact pair at this immutable public release; do not replace it.
gh release create updater-genesis "$releaseWork/catalog.json" "$releaseWork/catalog.sig.json" --target REVIEWED_COMMIT_SHA --title 'Updater signed genesis' --notes 'Reviewed empty initial update history' --latest=false
git init "$releaseWork/feed"
git -C "$releaseWork/feed" switch --orphan updates-stable
cp "$releaseWork/catalog.json" "$releaseWork/catalog.sig.json" "$releaseWork/feed/"
git -C "$releaseWork/feed" add catalog.json catalog.sig.json
git -C "$releaseWork/feed" commit -m 'Seed reviewed signed updater history'
git -C "$releaseWork/feed" remote add origin https://github.com/jnanasagara/enderchest.git
git -C "$releaseWork/feed" push origin HEAD:refs/heads/updates-stable
```

Use the genesis release asset URLs for the initial history variables and the
printed SHA-256 for the initial history pin. Require anonymous direct 200
responses from both raw feed URLs before dispatching the first 0.2.0 workflow.
Set appropriate Git author identity and authentication through your normal owner
tooling; do not embed credentials in the remote URL. A missing feed branch fails
before any image publication. Promotion captures the feed parent and rejects a
concurrent non-fast-forward change rather than replacing it. Protect publication
permissions and keep the feed branch public. No signed 0.1.5 release record is
invented. The initial
0.2.0 descriptor's explicit upgrade range begins at the reviewed legacy 0.1.5
schema; subsequent releases retain the complete published history. Do not reset
history or rewrite a previously published version or publication timestamp.

The workflow builds only Linux amd64 images, shared by Linux and Windows Desktop
Linux containers: three distinct immutable references in the single lowercase
`ghcr.io/jnanasagara/enderchest` repository. It anonymously pulls each digest,
checks OCI versions, verifies the app's baked package version and complete SQL
inventory, builds source archives into temporary output, signs exact catalog
bytes and the six-artifact checksum inventory, then publishes immutable version
assets. It anonymously retrieves and verifies signatures, checksums and bootstrap
identity **before** atomically committing the catalog/signature pair to the feed
branch. The configured feed uses direct HTTPS `https://raw.githubusercontent.com/jnanasagara/enderchest/updates-stable/catalog.json` and `https://raw.githubusercontent.com/jnanasagara/enderchest/updates-stable/catalog.sig.json` URLs;
GitHub release downloads redirect and are unsuitable for the controller's
no-redirect feed policy. A transient cache mismatch fails signature validation
and is retried; it cannot authenticate a mixed pair.

Relevant local tools (all required inputs fail closed):

```text
node scripts/build-update-catalog.mjs INPUT HISTORY HISTORY_SIGNATURE TRUSTED_KEYS OUTPUT_DIRECTORY
node scripts/sign-update-catalog.mjs PAYLOAD SIGNATURE TRUSTED_KEYS KEY_ID [catalog|assets]
node scripts/build-release.mjs --output TEMP_DIRECTORY [--bootstrap-assets REVIEWED_ASSET_DIRECTORY]
node scripts/verify-update-release.mjs HTTPS_VERSION_ASSET_BASE_URL TRUSTED_KEYS
```

The signer reads only `ENDER_RELEASE_PRIVATE_KEY` for private material. A source
bundle without reviewed bootstrap assets stays in manual mode. Release archives
exclude environment files, private keys, objects, backups, controller runtime
configuration, journal/status/requests, `.managed`, `.bootstrap-layout.json` and
symlinks. The empty top-level `backups/` directory contains no backup data.

Key rotation is a manual trust update: distribute a reviewed new public key to
hosts and release tooling through authenticated local installation changes
before using it. Retain old public keys so archived catalogs and recovery evidence
remain verifiable. Never trust a key because it arrived in a catalog/download;
there is no automatic key enrollment or trust bypass for development fixtures.

Before a public release, complete the published-GHCR bootstrap/update/recovery
acceptance against disposable real PostgreSQL/Garage data and real Windows Docker
Desktop acceptance (`scripts/test-windows-managed-updates.ps1`). Local HTTP Engine
and gateway fixtures establish protocol behavior; they do not prove that external
release credentials, registry visibility, VM bindings or a full published release
work. ARM images remain unsupported until tested.

Workflow syntax follows [GitHub image publication](https://docs.github.com/en/actions/tutorials/publish-packages/publish-docker-images),
[protected environments](https://docs.github.com/en/actions/reference/workflows-and-actions/deployments-and-environments),
[Docker Buildx](https://docs.docker.com/reference/cli/docker/buildx/build/), and the
[GitHub Git database API](https://docs.github.com/en/rest/git).
