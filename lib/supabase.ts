import { createClient, type SupabaseClient } from "@supabase/supabase-js";

let client: SupabaseClient | null = null;

// Reuse the browser client so PKCE and session updates share the same auth state.
export function getSupabase(): SupabaseClient {
  if (client) return client;
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
  if (!url || !key) {
    throw new Error("Faltan las variables públicas de Supabase en la configuración de la aplicación.");
  }
  if (!key.startsWith("sb_publishable_")) {
    throw new Error("Configura la publishable key de Supabase (sb_publishable_). Esta aplicación no utiliza claves secretas.");
  }
  const parsed = new URL(url);
  if (parsed.protocol !== "https:") throw new Error("La URL de Supabase debe comenzar por https://.");
  client = createClient(url, key, { auth: { flowType: "pkce", detectSessionInUrl: true } });
  return client;
}

export type JobType = "search_media" | "request_media" | "disk_status" | "library_list" | "library_preview" | "library_delete";
export type JobStatus = "pending" | "running" | "done" | "failed";

export interface Job {
  id: string;
  user_id: string;
  type: JobType;
  payload: Record<string, unknown>;
  status: JobStatus;
  result: Record<string, unknown> | null;
  error: string | null;
  created_at: string;
  finished_at: string | null;
}

export interface MediaResult {
  tmdb_id: number;
  media_type: "movie" | "tv";
  title: string;
  year: string | null;
  overview: string | null;
  poster_path?: string | null;
  availability?: string | null;
}
