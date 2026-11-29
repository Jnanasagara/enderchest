"use client";

import { useCallback, useEffect, useState } from "react";
import { api, ApiError } from "@/app/lib/client-api";
import type { UpdatesSnapshot } from "@/app/lib/updates";
import {
  acknowledgeUpdateSubmission, discardUpdateSubmission, newStatusCapability, newUpdateId,
  restoreStatusCapability, restoreUpdateSubmission, storeUpdateSubmission, trackUpdateProgress,
} from "@/updater/browser-status.mjs";
import type { Progress, StatusCapability, UpdateSubmission } from "@/updater/browser-status.mjs";

const UPDATES_API = "/api/admin/updates";
type Action = { command: "check" } | { command: "install"; targetVersion: string } | { command: "watch"; targetJobId: string };

export function useUpdates(refreshSignal: number) {
  const [snapshot, setSnapshot] = useState<UpdatesSnapshot | null>(null);
  const [readError, setReadError] = useState("");
  const [actionError, setActionError] = useState("");
  const [actionNote, setActionNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const [capability, setCapability] = useState<StatusCapability | null>(null);
  const [unconfirmed, setUnconfirmed] = useState<UpdateSubmission | null>(null);
  const [progress, setProgress] = useState<Progress | null>(null);
  const [progressJobId, setProgressJobId] = useState<string | null>(null);

  useEffect(() => {
    const timer = setTimeout(() => {
      setCapability(restoreStatusCapability());
      setUnconfirmed(restoreUpdateSubmission());
    }, 0);
    return () => clearTimeout(timer);
  }, []);

  useEffect(() => {
    if (!capability) return;
    return trackUpdateProgress(capability, value => {
      setProgressJobId(capability.jobId);
      setProgress(value);
    });
  }, [capability]);

  const acknowledge = useCallback((submission: UpdateSubmission, confirmedProgress?: Progress) => {
    try {
      const accepted = acknowledgeUpdateSubmission(submission, confirmedProgress?.state === "job");
      if (!accepted) return;
      setCapability(accepted);
      setProgressJobId(confirmedProgress ? accepted.jobId : null);
      setProgress(confirmedProgress ?? null);
      setUnconfirmed(null);
    } catch {
      setActionError("Could not save the confirmed request in this tab.");
    }
  }, []);

  useEffect(() => {
    if (!unconfirmed) return;
    return trackUpdateProgress(unconfirmed.capability, result => {
      if (result.state === "job") acknowledge(unconfirmed, result);
    });
  }, [acknowledge, unconfirmed]);

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const data = await api<UpdatesSnapshot>(UPDATES_API, {
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(6500)]),
        });
        if (typeof data.currentVersion !== "string" || !Array.isArray(data.history)) {
          throw new Error("Invalid update snapshot");
        }
        if (!controller.signal.aborted) {
          setSnapshot(data);
          setReadError("");
        }
      } catch (error) {
        if (controller.signal.aborted) return;
        if (error instanceof ApiError && (error.status === 401 || error.status === 403)) setSnapshot(null);
        setReadError("Could not refresh update status. Trying again.");
      }
      if (!controller.signal.aborted) timer = setTimeout(poll, 5000);
    }
    void poll();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [refreshSignal, revision]);

  async function submit(action: Action, retry?: UpdateSubmission) {
    if (busy || (unconfirmed && action.command !== "check" && !retry)) return;
    setBusy(true);
    setActionError("");
    setActionNote("");
    let submission = retry;
    try {
      const jobId = retry?.request.jobId ?? newUpdateId();
      if (action.command !== "check" && !submission) {
        submission = { request: { ...action, jobId },
          capability: newStatusCapability(action.command === "install" ? jobId : action.targetJobId, action.command) };
        try { storeUpdateSubmission(submission); } catch {
          setActionError("Allow session storage in this browser to keep update progress available during maintenance.");
          return;
        }
        setUnconfirmed(submission);
      }
      const result = await api<{ jobId: string }>(UPDATES_API, {
        method: "POST", body: JSON.stringify(submission?.request ?? { ...action, jobId }),
        headers: submission ? { authorization: "Bearer " + submission.capability.token } : undefined,
        signal: AbortSignal.timeout(8000),
      });
      if (result.jobId !== jobId) throw new Error("Unconfirmed request acknowledgment");
      if (submission) acknowledge(submission);
      else setActionNote("Update check requested.");
    } catch (error) {
      if (error instanceof ApiError && (error.status < 500 || error.code === "request-rejected")) {
        if (submission && error.code === "request-processed") {
          acknowledge(submission);
          setActionNote(error.message);
        } else if (error.code !== "request-status-unknown" || !submission) {
          if (submission) {
            try { discardUpdateSubmission(submission); } catch { /* Keep the held grant. */ }
            setUnconfirmed(null);
          }
          setActionError(error.message);
        }
      } else if (!submission) {
        setActionError("The request result is unknown. Update status will refresh automatically.");
      }
    } finally {
      setBusy(false);
      setRevision(value => value + 1);
    }
  }

  return {
    snapshot, readError, actionError, actionNote, busy, submit, unconfirmed: unconfirmed?.request ?? null,
    retry: () => { if (unconfirmed) void submit(unconfirmed.request, unconfirmed); },
    trackedJobId: capability?.jobId ?? null,
    trackedCommand: capability?.command,
    progress: capability?.jobId === progressJobId ? progress : null,
  };
}
