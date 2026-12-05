import type { SentinelInbox } from "./types.ts";

export type SentinelTab = "pending" | "duplicates";
export const SENTINEL_PAGE_SIZE = 25;
export const SENTINEL_COLLAPSED_LIMIT = 8;

export function sentinelView(inbox: SentinelInbox | null, tab: SentinelTab, offset: number, expanded: boolean) {
  const pending = inbox?.pending ?? [];
  const duplicates = inbox?.duplicates ?? [];
  return {
    pendingCount: inbox?.pending_count ?? 0,
    duplicateCount: duplicates.length,
    pending: tab === "pending" ? pending.slice(0, expanded ? undefined : SENTINEL_COLLAPSED_LIMIT) : [],
    duplicates: tab === "duplicates" ? duplicates.slice(0, expanded ? undefined : SENTINEL_COLLAPSED_LIMIT) : [],
    canPage: expanded && tab === "pending" && (offset > 0 || offset + SENTINEL_PAGE_SIZE < (inbox?.pending_count ?? 0)),
  };
}
