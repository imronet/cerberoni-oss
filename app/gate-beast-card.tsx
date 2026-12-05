"use client";

import { useEffect, useState, type CSSProperties } from "react";
import { BRAND } from "@/lib/branding";
import { fmt } from "@/lib/i18n";
import type { DiskReading } from "@/lib/jobs";
import { formatRelativeRecency, type TelemetryTone } from "@/lib/relative-time";
import { getSupabase } from "@/lib/supabase";
import { useI18n } from "./i18n-provider";
import WorkspaceCard from "./workspace-card";

type Activity = {
  disk?: DiskReading;
  muse?: string;
  forge?: string;
  courier?: string;
  sentinel?: string;
  sentinelLocked?: boolean;
};

export default function GateBeastCard({ disk, owner }: { disk?: DiskReading | null; owner: boolean }) {
  const { intlLocale, t } = useI18n();
  const [activity, setActivity] = useState<Activity>({});
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      const db = getSupabase();
      const [beast, sentinel] = await Promise.all([
        db.rpc("gate_beast_activity").abortSignal(controller.signal),
        owner ? db.rpc("treasury_sentinel_coverage").abortSignal(controller.signal) : null,
      ]);
      const sentinelLatest = [sentinel?.data?.last_alert, sentinel?.data?.last_device_seen]
        .filter((date): date is string => typeof date === "string")
        .sort((a, b) => Date.parse(b) - Date.parse(a))[0];
      if (!controller.signal.aborted) {
        setNowMs(Date.now());
        setActivity({
          ...(beast.data ?? {}),
          sentinel: sentinelLatest,
          sentinelLocked: sentinel?.error?.code === "PT428",
        });
      }
    }
    void load().catch(() => {});
    return () => controller.abort();
  }, [owner]);

  const copy = t.beast;
  const bestDisk =
    disk && (!activity.disk || Date.parse(disk.updated ?? "") > Date.parse(activity.disk.updated ?? ""))
      ? disk
      : activity.disk;
  const gbFormat = new Intl.NumberFormat(intlLocale, { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  const dateTime = new Intl.DateTimeFormat(intlLocale, { dateStyle: "short", timeStyle: "short" });

  const services = [
    { label: copy.muse, date: activity.muse, fallback: undefined, locked: false, lockedHint: undefined },
    { label: copy.forge, date: activity.forge, fallback: undefined, locked: false, lockedHint: undefined },
    { label: copy.courier, date: activity.courier, fallback: undefined, locked: false, lockedHint: undefined },
    {
      label: copy.sentinel,
      date: activity.sentinel,
      fallback: activity.sentinelLocked ? copy.sentinelLocked : undefined,
      locked: Boolean(activity.sentinelLocked),
      lockedHint: activity.sentinelLocked ? copy.sentinelLockedHint : undefined,
    },
  ] as const;

  const serviceRecencies = services.map((service) => ({
    ...service,
    recency: formatRelativeRecency(service.date, {
      nowMs,
      intlLocale,
      justNowLabel: copy.justNow,
    }),
  }));

  const diskRecency = formatRelativeRecency(bestDisk?.updated, {
    nowMs,
    intlLocale,
    justNowLabel: copy.justNow,
  });

  const allTones = [
    ...(diskRecency ? [diskRecency.tone] : []),
    ...serviceRecencies.flatMap((item) => (item.recency ? [item.recency.tone] : [])),
  ];
  const overallTone: Exclude<TelemetryTone, "locked"> = allTones.includes("fresh")
    ? "fresh"
    : allTones.length > 0 || bestDisk
      ? "idle"
      : "stale";
  const overallLabel =
    overallTone === "fresh"
      ? copy.statusOnline
      : overallTone === "idle"
        ? copy.statusIdle
        : copy.statusStandby;

  const usedPct =
    bestDisk && bestDisk.total > 0
      ? Math.min(100, Math.max(0, ((bestDisk.total - bestDisk.free) / bestDisk.total) * 100))
      : 0;
  const freeRatio = bestDisk && bestDisk.total > 0 ? bestDisk.free / bestDisk.total : 1;
  const diskLevel = !bestDisk ? "empty" : freeRatio < 0.07 ? "critical" : freeRatio < 0.15 ? "low" : "normal";

  function content(showTimestamps: boolean) {
    return (
      <div className="workspace-telemetry beast-telemetry">
        <div className="beast-meta-bar">
          <span className="beast-hardware-badge">{copy.hardware}</span>
          <span className="beast-status-pill" data-tone={overallTone}>
            <span className="telemetry-dot" data-tone={overallTone} aria-hidden="true" />
            {overallLabel}
          </span>
        </div>

        <div className="beast-storage" title={diskRecency?.exact}>
          <div className="beast-storage-row">
            <span>{copy.disk}</span>
            <strong className="beast-storage-value">
              {bestDisk
                ? fmt(copy.diskUsage, {
                    free: gbFormat.format(bestDisk.free),
                    total: gbFormat.format(bestDisk.total),
                  })
                : copy.unknown}
            </strong>
          </div>
          <div className="beast-storage-track" data-level={diskLevel} aria-hidden="true">
            <span style={{ "--beast-fill": `${usedPct.toFixed(1)}%` } as CSSProperties} />
          </div>
          {showTimestamps && diskRecency && (
            <small className="beast-timestamp">{dateTime.format(new Date(diskRecency.iso))}</small>
          )}
        </div>

        <div className="beast-service-grid">
          {serviceRecencies.map(({ label, recency, fallback, locked, lockedHint }) => {
            const tone: TelemetryTone = recency ? recency.tone : locked ? "locked" : "stale";
            return (
              <div key={label} className="beast-service-cell" title={recency?.exact ?? lockedHint}>
                <span className="beast-service-head">
                  <span className="telemetry-dot" data-tone={tone} aria-hidden="true" />
                  <span className="beast-service-name">{label}</span>
                </span>
                <span className="beast-service-value">
                  {recency ? (
                    <time dateTime={recency.iso} title={recency.exact}>
                      {recency.relative}
                    </time>
                  ) : (
                    fallback ?? copy.unknown
                  )}
                </span>
                {showTimestamps && recency && <small className="beast-timestamp">{recency.exact}</small>}
                {showTimestamps && !recency && lockedHint && <small className="beast-timestamp">{lockedHint}</small>}
              </div>
            );
          })}
        </div>
      </div>
    );
  }

  return (
    <WorkspaceCard title={BRAND.server} compact className="gate-beast-card" expanded={content(true)}>
      {content(false)}
    </WorkspaceCard>
  );
}
