export type TelemetryTone = "fresh" | "idle" | "stale" | "locked";

const MINUTE_SECONDS = 60;
const HOUR_SECONDS = 60 * MINUTE_SECONDS;
const DAY_SECONDS = 24 * HOUR_SECONDS;
const MONTH_SECONDS = 30 * DAY_SECONDS;
const YEAR_SECONDS = 365 * DAY_SECONDS;

export interface RelativeRecency {
  tone: Exclude<TelemetryTone, "locked">;
  relative: string;
  exact: string;
  iso: string;
}

export function formatRelativeRecency(
  isoDate: string | null | undefined,
  options: {
    nowMs: number;
    intlLocale: string;
    justNowLabel: string;
    timeZone?: string;
  },
): RelativeRecency | null {
  if (!isoDate) return null;
  const parsedMs = Date.parse(isoDate);
  if (!Number.isFinite(parsedMs)) return null;

  const diffSeconds = Math.max(0, Math.round((options.nowMs - parsedMs) / 1000));
  const tone: Exclude<TelemetryTone, "locked"> =
    diffSeconds <= DAY_SECONDS
      ? "fresh"
      : diffSeconds <= 7 * DAY_SECONDS
        ? "idle"
        : "stale";

  const exactFormatter = new Intl.DateTimeFormat(options.intlLocale, {
    dateStyle: "short",
    timeStyle: "short",
    ...(options.timeZone ? { timeZone: options.timeZone } : {}),
  });
  const exact = exactFormatter.format(new Date(parsedMs));

  if (diffSeconds < MINUTE_SECONDS) {
    return { tone, relative: options.justNowLabel, exact, iso: isoDate };
  }

  const rtf = new Intl.RelativeTimeFormat(options.intlLocale, {
    numeric: "auto",
    style: "short",
  });

  let relative: string;
  if (diffSeconds < HOUR_SECONDS) {
    relative = rtf.format(-Math.round(diffSeconds / MINUTE_SECONDS), "minute");
  } else if (diffSeconds < DAY_SECONDS) {
    relative = rtf.format(-Math.round(diffSeconds / HOUR_SECONDS), "hour");
  } else if (diffSeconds < MONTH_SECONDS) {
    relative = rtf.format(-Math.round(diffSeconds / DAY_SECONDS), "day");
  } else if (diffSeconds < YEAR_SECONDS) {
    relative = rtf.format(-Math.round(diffSeconds / MONTH_SECONDS), "month");
  } else {
    relative = rtf.format(-Math.round(diffSeconds / YEAR_SECONDS), "year");
  }

  return { tone, relative, exact, iso: isoDate };
}
