import type { JobType } from "./supabase.ts";

const queries = ["search_media", "disk_status", "library_list", "library_preview"] as const;
export type ArchiveScope = "all" | "media" | "music" | "queries" | "recent";

export function archiveScope(scope: ArchiveScope, canMusic: boolean): {
  media: readonly JobType[] | null; music: boolean;
} {
  const requests = ["request_media", "library_delete"] as const;
  return {
    media: scope === "music" ? null : scope === "queries" ? queries : scope === "media"
      ? ["request_media"] : scope === "recent" ? requests : [...requests, ...queries],
    music: canMusic && scope !== "media" && scope !== "queries",
  };
}

export function isArchiveQuery(type: JobType): boolean {
  return queries.some((operation) => operation === type);
}
