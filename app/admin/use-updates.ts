"use client";

import { useEffect, useState } from "react";
import { api, ApiError } from "@/app/lib/client-api";
import type { UpdatesSnapshot } from "@/app/lib/updates";
import {
  newStatusCapability, newUpdateId, restoreStatusCapability, storeStatusCapability, trackUpdateProgress,
} from "@/updater/browser-status.mjs";
import type { Progress, StatusCapability } from "@/updater/browser-status.mjs";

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
  const [progress, setProgress] = useState<Progress | null>(null);
  const [progressJobId, setProgressJobId] = useState<string | null>(null);

  useEffect(() => {
    const timer = setTimeout(() => setCapability(restoreStatusCapability()), 0);
    return () => clearTimeout(timer);
  }, []);

  useEffect(() => {
    if (!capability) return;
    return trackUpdateProgress(capability, value => {
      setProgressJobId(capability.jobId);
      setProgress(value);
    });
  }, [capability]);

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

  async function submit(action: Action) {
    if (busy) return;
    setBusy(true);
    setActionError("");
    setActionNote("");
    const previous = restoreStatusCapability();
    const previousProgress = previous?.jobId === progressJobId ? progress : null;
    let requested: StatusCapability | null = null;
    try {
      const jobId = newUpdateId();
      if (action.command !== "check") {
        requested = newStatusCapability(action.command === "install" ? jobId : action.targetJobId, action.command);
        try { storeStatusCapability(requested); } catch {
          setActionError("Allow session storage in this browser to keep update progress available during maintenance.");
          return;
        }
        setCapability(requested);
        setProgressJobId(null);
        setProgress(null);
      }
      await api<{ jobId: string }>(UPDATES_API, {
        method: "POST", body: JSON.stringify({ ...action, jobId }),
        headers: requested ? { authorization: "Bearer " + requested.token } : undefined,
        signal: AbortSignal.timeout(8000),
      });
      if (action.command === "check") setActionNote("Update check requested.");
    } catch (error) {
      if (error instanceof ApiError && (error.status < 500 || error.code === "request-rejected")) {
        const keepTracking = error.status === 409
          && (error.code === "request-processed" || error.code === "request-status-unknown");
        if (requested && !keepTracking) {
          try { storeStatusCapability(previous); } catch { /* The API rejected the request. */ }
          setCapability(previous);
          setProgressJobId(previousProgress ? previous?.jobId ?? null : null);
          setProgress(previousProgress);
        }
        setActionError(error.message);
      } else {
        setActionError("The request result is unknown. Update status will refresh automatically.");
      }
    } finally {
      setBusy(false);
      setRevision(value => value + 1);
    }
  }

  return {
    snapshot, readError, actionError, actionNote, busy, submit,
    trackedJobId: capability?.jobId ?? null,
    trackedCommand: capability?.command,
    progress: capability?.jobId === progressJobId ? progress : null,
  };
}
