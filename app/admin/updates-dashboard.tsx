"use client";

import { useEffect, useRef, useState } from "react";
import { Archive, Download, RefreshCw } from "lucide-react";
import type { UpdateJob, UpdatesSnapshot } from "@/app/lib/updates";
import { phaseLabels, progressMessages } from "@/updater/browser-status.mjs";
import type { Progress } from "@/updater/browser-status.mjs";
import { UpdateCountdown } from "@/app/ui/update-countdown";
import { useUpdates } from "./use-updates";

const reasons = {
  updater: "This release needs a newer updater on the host.",
  platform: "This release does not support the installed platform.",
  "upgrade-path": "This release requires a different upgrade path from the running version.",
};

function dateLabel(value: string, timeZone: string) {
  return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short", timeZone }).format(new Date(value));
}

function triggerLabel(trigger: UpdateJob["trigger"]) {
  return trigger === "deadline" ? "Automatic deadline" : "Administrator approval";
}

function releaseStatus(snapshot: UpdatesSnapshot) {
  if (snapshot.availability === "bootstrap-required") return "Manual bootstrap required";
  if (snapshot.availability === "worker-unavailable") return "Updater unavailable";
  if (snapshot.catalogStatus === "unchecked") return "Release catalog unchecked";
  if (snapshot.catalogStatus === "failed") return "Update check failed";
  if (snapshot.catalogStatus === "stale") return "Release catalog is stale";
  if (snapshot.catalogStatus === "unknown") return "Release compatibility unavailable";
  if (snapshot.latestRelease?.compatibility === "manual") return "Manual upgrade required for the latest release";
  return snapshot.availableRelease ? "Compatible update available" : "Up to date";
}

function ConfirmUpdate({ version, previousVersion, onClose, onInstall }: {
  version: string; previousVersion?: string; onClose: () => void; onInstall: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current;
    if (element && !element.open) element.showModal();
  }, []);

  return <dialog className="dialog update-confirm" ref={dialog} onClose={onClose} aria-labelledby="confirm-update">
    <h2 id="confirm-update">Install v{version}?</h2>
    {previousVersion && <p className="dialog-copy">The earlier request for v{previousVersion} may still run.
      Approving v{version} replaces the request this tab tracks. The updater runs one installation at a time.</p>}
    <p className="dialog-copy">Maintenance can begin shortly after approval. EnderChest waits for active operations,
      creates and verifies a backup, and temporarily closes access while it installs this release.</p>
    <form method="dialog" className="update-actions">
      <button className="secondary-button">Back</button>
      <button type="button" className="primary-button" onClick={() => { dialog.current?.close(); onInstall(); }}>
        {previousVersion ? "Replace approval and install" : "Install"} v{version}
      </button>
    </form>
  </dialog>;
}

function UpdateProgress({ job, progress, timeZone }: { job: UpdateJob | null; progress: Progress | null; timeZone: string }) {
  return <div className="update-job-status" role="status">
    {job && <>
      <strong>{phaseLabels[job.phase]}</strong>
      <p>v{job.targetVersion} · {triggerLabel(job.trigger)} · <time dateTime={job.updatedAt}>{dateLabel(job.updatedAt, timeZone)}</time></p>
      {job.message && <p>{job.message}</p>}
      {job.phase === "warning" && job.warningUntil && <p>Maintenance starts in <UpdateCountdown until={job.warningUntil} seconds /></p>}
    </>}
    {progress && progress.state !== "job" && <p>{progressMessages[progress.state]}</p>}
    {!job && !progress && <p>No update is in progress.</p>}
  </div>;
}

export default function UpdatesDashboard({ refreshSignal }: { refreshSignal: number }) {
  const { snapshot, readError, actionError, actionNote, signInRequired, busy, submit, unconfirmed, delivery, retry,
    trackedJobId, trackedCommand, progress } = useUpdates(refreshSignal);
  const [confirmation, setConfirmation] = useState<string | null>(null);
  const ready = !readError && snapshot?.availability === "ready";
  const latest = snapshot?.latestRelease;
  const available = snapshot?.availableRelease;
  const automatic = snapshot?.automaticRelease;
  const timeZone = snapshot?.timeZone ?? "UTC";
  const active = snapshot?.activeJob ?? null;
  const candidateJobId = unconfirmed?.command === "install" ? unconfirmed.jobId : unconfirmed?.targetJobId;
  const candidateFinished = snapshot?.history.find(job => job.id === candidateJobId);
  const watchTarget = active ?? candidateFinished;
  const finished = active ? null : snapshot?.history.find(job => job.id === trackedJobId) ?? null;
  const trackedProgress = !active || trackedJobId === active.id ? progress : null;
  const shownProgress = finished && trackedProgress?.state === "waiting" ? null
    : trackedProgress ?? (!active && !finished && trackedJobId ? { state: "waiting" } as const : null);
  const shownJob = trackedProgress?.state === "job" ? trackedProgress.job : active ?? finished;
  const waitingForApproval = trackedCommand !== "watch" && shownProgress?.state === "waiting";
  const pendingApproval = unconfirmed?.command === "install" && !candidateFinished ? unconfirmed : null;
  const canInstall = ready && snapshot.catalogStatus === "checked" && !!available && !active && !waitingForApproval
    && pendingApproval?.targetVersion !== available.version;
  const canWatch = ready && active && !unconfirmed && (active.id !== trackedJobId || progress?.state === "denied");
  const canRecoverWatch = ready && unconfirmed && watchTarget?.id === candidateJobId && (delivery || candidateFinished);

  return <div className="host-dashboard updates-dashboard">
    {readError && <div className="alert error update-feedback" role="alert">{readError}</div>}
    {actionError && <div className="alert error update-feedback" role="alert">
      <span>{actionError}</span>{signInRequired && <a href="/login">Sign in to retry</a>}
    </div>}
    {actionNote && <p className="update-feedback" role="status">{actionNote}</p>}

    <section className="host-section" aria-labelledby="updates-release">
      <div className="update-section-heading">
        <div>
          <h2 id="updates-release">Stable releases</h2>
          <p className="update-intro" role="status">{readError ? "Update status unavailable"
            : snapshot ? releaseStatus(snapshot) : "Loading update status…"}</p>
        </div>
        <button className="secondary-button" disabled={!ready || busy} onClick={() => void submit({ command: "check" })}>
          <RefreshCw size={16} aria-hidden="true" /> Check for updates
        </button>
      </div>
      {snapshot && <dl className="update-facts">
        <div><dt>Running version</dt><dd>v{snapshot.currentVersion}</dd></div>
        <div><dt>Latest signed release</dt><dd>{latest ? `v${latest.version}` : "Unknown"}</dd></div>
        <div><dt>Last verified check</dt><dd>{snapshot.checkedAt
          ? <time dateTime={snapshot.checkedAt}>{dateLabel(snapshot.checkedAt, timeZone)}</time> : "No verified check yet"}</dd></div>
      </dl>}
      {snapshot?.message && <p className="update-detail">{snapshot.message}</p>}
      {snapshot?.lastCheckError && <p className="update-detail">{snapshot.lastCheckError}</p>}
      {latest?.compatibility === "manual" && <p className="update-detail">{reasons[latest.reason]}</p>}
      {latest?.notes && <div className="update-release-notes">
        <h3>Release notes for v{latest.version}</h3><p>{latest.notes}</p>
      </div>}
      {available && <div className="update-release-action">
        <div><strong>Compatible release v{available.version}</strong>
          {latest?.version !== available.version && available.notes && <p>{available.notes}</p>}</div>
        <button className="primary-button" disabled={!canInstall || busy} onClick={() => setConfirmation(available.version)}>
          <Download size={16} aria-hidden="true" /> Update now
        </button>
      </div>}
    </section>

    <section className="host-section" aria-labelledby="updates-schedule">
      <h2 id="updates-schedule">Automatic installation</h2>
      {automatic && <p className="update-deadline"><strong>v{automatic.version}</strong> · <UpdateCountdown until={automatic.deadline} />
        <time className="update-deadline-absolute" dateTime={automatic.deadline}>{dateLabel(automatic.deadline, timeZone)}</time>
        <span>{timeZone}</span></p>}
      <p className="update-detail">EnderChest automatically installs eligible releases after seven days from signed publication.
        It gives users a five-minute warning before automatic maintenance.</p>
      <p className="update-backup"><Archive size={16} aria-hidden="true" /><span>Backup destination</span>
        <strong>{snapshot?.backupDirectory ?? "Unavailable"}</strong></p>
    </section>

    <section className="host-section" aria-labelledby="updates-progress">
      <div className="update-section-heading">
        <h2 id="updates-progress">Update progress</h2>
        {canWatch && <button className="secondary-button" disabled={busy}
          onClick={() => void submit({ command: "watch", targetJobId: active.id })}>Track progress during maintenance</button>}
      </div>
      <UpdateProgress job={shownJob} progress={shownProgress} timeZone={timeZone} />
      {unconfirmed && <div className="update-release-action">
        <p role="status">{busy ? "Confirming the update request…"
          : candidateFinished ? "The update ended. Progress access is still unconfirmed."
            : progressMessages[delivery ?? "unconfirmed"]}</p>
        <div className="update-actions">
          <button className="secondary-button" disabled={busy || !snapshot || !!readError} onClick={retry}>
            {unconfirmed.command === "install" ? `Retry v${unconfirmed.targetVersion} approval` : "Retry progress request"}
          </button>
          {canRecoverWatch && watchTarget && <button className="secondary-button" disabled={busy}
            onClick={() => void submit({ command: "watch", targetJobId: watchTarget.id })}>
            Request new progress access for v{watchTarget.targetVersion}
          </button>}
        </div>
      </div>}
    </section>

    <section className="host-section" aria-labelledby="updates-history">
      <h2 id="updates-history">Update history</h2>
      {snapshot?.history.length ? <>
        <p className="update-detail">Host time zone <strong>{timeZone}</strong></p>
        <ul className="update-history">
        {snapshot.history.map(job => <li key={job.id}>
          <div><strong>v{job.targetVersion}</strong><p>{triggerLabel(job.trigger)}</p></div>
          <div><strong>{phaseLabels[job.phase]}</strong>{job.message && <p>{job.message}</p>}</div>
          <dl className="update-job-times">
            <div><dt>Started</dt><dd><time dateTime={job.createdAt}>{dateLabel(job.createdAt, timeZone)}</time></dd></div>
            {job.deadline && <div><dt>Deadline</dt><dd><time dateTime={job.deadline}>{dateLabel(job.deadline, timeZone)}</time></dd></div>}
          </dl>
        </li>)}
        </ul>
      </> : <p className="update-detail">{snapshot?.availability === "ready" ? "No completed update attempts yet." : "Update history unavailable."}</p>}
    </section>
    {confirmation && <ConfirmUpdate version={confirmation} previousVersion={pendingApproval?.targetVersion}
      onClose={() => setConfirmation(null)}
      onInstall={() => void submit({ command: "install", targetVersion: confirmation })} />}
  </div>;
}
