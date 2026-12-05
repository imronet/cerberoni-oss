export type AppId = "seerr" | "radarr" | "sonarr" | "qbittorrent" | "server" | "apple_music";
export type Operation = "search" | "request" | "read" | "delete" | "download";
export interface Permission { app: AppId; operation: Operation }
export interface Access { allowed: boolean; email: string | null; is_admin: boolean; permissions: Permission[] }
export const LIBRARY_APPS = { movie: "radarr", tv: "sonarr", download: "qbittorrent" } as const;
const APPS = new Set(["seerr", "radarr", "sonarr", "qbittorrent", "server", "apple_music"]);
const OPERATIONS = new Set(["search", "request", "read", "delete", "download"]);

// Validate the RPC shape before using it to render controls.
export function readAccess(value: unknown): Access {
  if (!value || typeof value !== "object") throw new Error("La respuesta de permisos no es válida.");
  const row = value as Record<string, unknown>;
  if (typeof row.allowed !== "boolean" || typeof row.is_admin !== "boolean" ||
      (row.email !== null && typeof row.email !== "string") || !Array.isArray(row.permissions) ||
      row.permissions.some((p) => !p || typeof p !== "object" || !APPS.has(p.app) || !OPERATIONS.has(p.operation))) {
    throw new Error("La respuesta de permisos no es válida.");
  }
  return row as unknown as Access;
}

export function can(access: Access, app: AppId, operation: Operation): boolean {
  return access.allowed && access.permissions.some((p) => p.app === app && p.operation === operation);
}

// Mirror the operation mapping for UI affordances; SQL enforces the permission.
export function canSubmit(access: Access, type: string, payload: Record<string, unknown>): boolean {
  if (type === "search_media") return can(access, "seerr", "search");
  if (type === "request_media") return can(access, "seerr", "request");
  if (type === "disk_status") return can(access, "server", "read");
  const kind = payload.media_type;
  if (kind !== "movie" && kind !== "tv" && kind !== "download") return false;
  const app = LIBRARY_APPS[kind];
  if (type === "library_list") return can(access, app, "read");
  return (type === "library_preview" || type === "library_delete") && can(access, app, "read") && can(access, app, "delete");
}
