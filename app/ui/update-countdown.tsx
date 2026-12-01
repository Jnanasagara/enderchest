"use client";

import { useEffect, useState } from "react";

export function UpdateCountdown({ until, seconds = false }: { until: string; seconds?: boolean }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), seconds ? 1000 : 30_000);
    return () => clearInterval(timer);
  }, [seconds]);

  const remaining = Math.max(0, Date.parse(until) - now);
  if (seconds) {
    const total = Math.ceil(remaining / 1000);
    const minutes = Math.floor(total / 60);
    return <time dateTime={until} aria-live="off">{minutes}:{String(total % 60).padStart(2, "0")}</time>;
  }
  const total = Math.ceil(remaining / 60_000);
  if (!total) return <span>Deadline reached</span>;
  const days = Math.floor(total / (24 * 60));
  const hours = Math.floor((total / 60) % 24);
  const minutes = total % 60;
  const duration = [days && `${days} ${days === 1 ? "day" : "days"}`,
    hours && `${hours} ${hours === 1 ? "hour" : "hours"}`, minutes && `${minutes} min`].filter(Boolean).join(" ");
  return <time dateTime={until} aria-live="off">{duration} remaining</time>;
}
