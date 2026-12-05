"use client";

import { useEffect, useState } from "react";

export function useCountdown(until?: string | null, skew = 0) {
  const deadline = until ? Date.parse(until) - skew : 0;
  const [now, tick] = useState(Date.now);
  useEffect(() => {
    tick(Date.now());
    if (!deadline || deadline <= Date.now()) return;
    const interval = setInterval(() => {
      const time = Date.now();
      tick(time);
      if (time >= deadline) clearInterval(interval);
    }, 1000);
    return () => clearInterval(interval);
  }, [deadline]);
  return Number.isFinite(deadline) ? Math.max(0, Math.ceil((deadline - now) / 1000)) : 0;
}

export function formatCountdown(seconds: number) {
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  return (hours ? [hours, minutes, seconds % 60] : [minutes, seconds % 60])
    .map((value) => String(value).padStart(2, "0")).join(":");
}
