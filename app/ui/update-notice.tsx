"use client";

import { useEffect, useState } from "react";
import { Clock } from "lucide-react";
import { UpdateCountdown } from "./update-countdown";

type MaintenanceNotice = { maintenance: boolean; startsAt: string | null };

export default function UpdateNotice() {
  const [notice, setNotice] = useState<MaintenanceNotice | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      let interval = 15_000;
      try {
        const response = await fetch("/__enderchest/update-notice", {
          cache: "no-store", credentials: "omit", redirect: "error",
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]),
        });
        if (response.status === 404) interval = 60_000;
        if (response.ok) {
          const payload = await response.json();
          if (!controller.signal.aborted && typeof payload?.maintenance === "boolean"
              && (payload.startsAt === null || (typeof payload.startsAt === "string" && Number.isFinite(Date.parse(payload.startsAt))))) {
            setNotice({ maintenance: payload.maintenance, startsAt: payload.startsAt });
          }
        }
      } catch {
        // Keep any established warning while the gateway is briefly unreachable.
      }
      if (!controller.signal.aborted) timer = setTimeout(poll, interval);
    }
    void poll();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, []);

  if (!notice) return null;
  const { maintenance, startsAt } = notice;
  if (!maintenance && !startsAt) return null;

  return <div className="update-notice" role="status">
    <Clock size={16} aria-hidden="true" />
    {maintenance
      ? <span>Maintenance is in progress.</span>
      : startsAt && <><span>Maintenance starts in</span> <UpdateCountdown key={startsAt} until={startsAt} seconds />
        <span className="update-notice-instruction">Finish your current work before maintenance.</span></>}
  </div>;
}
