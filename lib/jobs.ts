import type { Job, JobType, MediaResult } from "./supabase";

export const JOB_COLUMNS = "id,user_id,type,payload,status,result,error,created_at,finished_at";
export const STATUS_LABELS = { pending: "En cola", running: "Procesando", done: "Completado", failed: "Falló" };

// Translate known database errors without returning arbitrary server details.
export function queueError(error: { code: string; message: string }, fallback: string): string {
  if (error.code === "PT429") {
    switch (error.message) {
      case "Límite de solicitudes":
        return "Alcanzaste el límite de envíos recientes. Los trabajos que ya terminaron también cuentan. Inténtalo más tarde.";
      case "Cola de Media llena":
        return "Hay demasiados trabajos activos en Media. Espera a que termine alguno.";
      case "Cola de Música llena":
        return "Hay demasiados trabajos activos en Música. Espera a que termine alguno.";
      default:
        return "Se alcanzó un límite de solicitudes. Inténtalo más tarde.";
    }
  }
  if (error.code === "PT409") return "Ya hay un trabajo equivalente en curso. Revisa Actividad.";
  if (error.code === "PT410") return "La revisión de borrado caducó o ya fue usada. Abre una revisión nueva.";
  if (error.code === "PT422") return "Los datos de la solicitud no son válidos. Recarga la página y revisa la selección.";
  return fallback;
}

export function isActive(job: Job | null | undefined): boolean {
  return job?.status === "pending" || job?.status === "running";
}

export function parseSeasons(value: string): number[] {
  const parts = value.split(",").map((part) => part.trim());
  if (!parts.length || parts.length > 3 || parts.some((part) => !/^[1-9]\d*$/.test(part))) {
    throw new Error("Escribe de 1 a 3 temporadas separadas por comas, por ejemplo: 1, 2.");
  }
  const seasons = parts.map(Number);
  if (seasons.some((season) => !Number.isSafeInteger(season)) || new Set(seasons).size !== seasons.length) {
    throw new Error("Las temporadas deben ser números positivos y no repetirse.");
  }
  return seasons.sort((a, b) => a - b);
}

export function requestPayload(media: MediaResult, seasons: string): Record<string, unknown> {
  if (!Number.isSafeInteger(media.tmdb_id) || media.tmdb_id <= 0 || !["movie", "tv"].includes(media.media_type)) {
    throw new Error("Este resultado no tiene un identificador de contenido válido.");
  }
  return { media_type: media.media_type, tmdb_id: media.tmdb_id, ...(media.media_type === "tv" ? { seasons: parseSeasons(seasons) } : {}) };
}

export function jobDescription(job: Job): string {
  if (job.type === "search_media") return `Búsqueda: ${String(job.payload.query ?? "")}`;
  if (job.type === "disk_status") return "Consulta de espacio en disco";
  if (job.type === "library_list") return "Consulta de biblioteca";
  if (job.type === "library_preview") return "Revisión de borrado";
  if (job.type === "library_delete") return `Borrado: ${String(job.result?.title ?? job.payload.display_title ?? "biblioteca")}`;
  const kind = job.payload.media_type === "tv" ? "Serie" : "Película";
  const seasons = Array.isArray(job.payload.seasons) ? ` · Temporadas ${job.payload.seasons.join(", ")}` : "";
  const title = typeof job.payload.display_title === "string" && job.payload.display_title.trim();
  return `${title ? `Pedido: ${title}` : `${kind} · TMDB ${String(job.payload.tmdb_id ?? "")}`}${seasons}`;
}

// A UI hint for requests with the same seasons in any order.
export function sameRequest(job: Job, payload: Record<string, unknown>): boolean {
  const normalized = (value: unknown) => Array.isArray(value) ? [...value].sort((a, b) => Number(a) - Number(b)) : [];
  return job.type === "request_media" && job.status !== "failed" && job.payload.media_type === payload.media_type &&
    job.payload.tmdb_id === payload.tmdb_id && JSON.stringify(normalized(job.payload.seasons)) === JSON.stringify(normalized(payload.seasons));
}

export function searchResults(job: Job | undefined): MediaResult[] {
  const results = job?.result?.results;
  if (!Array.isArray(results)) return [];
  return results.filter((item): item is MediaResult => item !== null && typeof item === "object" &&
    Number.isSafeInteger(item.tmdb_id) && item.tmdb_id > 0 && typeof item.title === "string" && (item.media_type === "movie" || item.media_type === "tv"));
}

export interface DiskReading {
  free: number;
  total: number;
  updated: string | null;
}

function jobTimestampMs(job: Job): number {
  const raw = job.finished_at ?? job.created_at;
  const parsed = raw ? Date.parse(raw) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : 0;
}

// Resolve the latest disk reading for the sidebar meter: prefers a newer completed
// library_delete's real `free_after_gb` measurement over an older `disk_status` job
// while preserving `total_gb` from the latest completed `disk_status`.
export function resolveLatestDiskReading(jobs: readonly Job[]): DiskReading | null {
  let latestDisk: { free: number; total: number; updated: string | null; ms: number } | null = null;
  let latestDelete: { free: number; updated: string | null; ms: number } | null = null;

  for (const job of jobs) {
    if (job.status !== "done" || !job.result) continue;
    const ms = jobTimestampMs(job);
    if (job.type === "disk_status") {
      const free = job.result.free_gb;
      const total = job.result.total_gb;
      if (typeof free === "number" && Number.isFinite(free) && free >= 0 && typeof total === "number" && Number.isFinite(total) && total > 0) {
        if (!latestDisk || ms > latestDisk.ms) {
          latestDisk = { free, total, updated: job.finished_at ?? job.created_at, ms };
        }
      }
    } else if (job.type === "library_delete") {
      const freeAfter = job.result.free_after_gb;
      if (typeof freeAfter === "number" && Number.isFinite(freeAfter) && freeAfter >= 0) {
        if (!latestDelete || ms > latestDelete.ms) {
          latestDelete = { free: freeAfter, updated: job.finished_at ?? job.created_at, ms };
        }
      }
    }
  }

  if (!latestDisk) return null;
  if (latestDelete && latestDelete.ms > latestDisk.ms) {
    const rounded = Math.round(latestDelete.free * 10) / 10;
    return {
      free: Math.min(latestDisk.total, rounded),
      total: latestDisk.total,
      updated: latestDelete.updated,
    };
  }
  return { free: latestDisk.free, total: latestDisk.total, updated: latestDisk.updated };
}

export type CreateJob = (type: JobType, payload: Record<string, unknown>) => Promise<Job | null>;
