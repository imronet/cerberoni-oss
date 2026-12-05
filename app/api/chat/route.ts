import { can } from "@/lib/access";
import { tmdbConfigured } from "@/lib/cinema-catalog";
import { runGateAgent, sanitizeEntitiesForPrompt } from "@/lib/gate/agent";
import {
  buildThreadWorkingMemory,
  deriveEntitiesFromTurns,
  readThreadEntities,
  type ThreadEntity,
  type ThreadTurnSnapshot,
} from "@/lib/gate/context";
import { shareableChatText } from "@/lib/gemini";
import { queueError } from "@/lib/jobs";
import { oracleReporter } from "@/lib/oracle";
import { createUserSupabaseClient, loadUserAccess, readBearerToken } from "@/lib/server-auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 45;

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const MAX_REQUEST_BYTES = 8192;

// Stop reading once the request exceeds the byte limit.
async function readChatBody(request: Request) {
  if (!request.body || Number(request.headers.get("content-length")) > MAX_REQUEST_BYTES) throw new Error();
  const reader = request.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let body = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return JSON.parse(body + decoder.decode());
      bytes += value.byteLength;
      if (bytes > MAX_REQUEST_BYTES) throw new Error();
      body += decoder.decode(value, { stream: true });
    }
  } catch (error) {
    void reader.cancel().catch(() => undefined);
    throw error;
  } finally { reader.releaseLock(); }
}

function formatSse(event: string, data: Record<string, unknown>): Uint8Array {
  return new TextEncoder().encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

export function GET() {
  return Response.json(
    { configured: Boolean(process.env.GEMINI_API_KEY?.trim()) },
    { headers: { "Cache-Control": "private, no-store" } },
  );
}

export async function POST(request: Request) {
  const token = readBearerToken(request);
  if (!token) return Response.json({ error: "Vuelve a iniciar sesión." }, { status: 401 });
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  const db = createUserSupabaseClient(token);
  if (!apiKey || !db) return Response.json({ error: "El chat todavía no está configurado." }, { status: 503 });

  let message: string;
  let threadId: string | null;
  let locale: "es" | "en" = "es";
  try {
    const data = await readChatBody(request);
    if (typeof data?.message !== "string" || (data.threadId != null && (typeof data.threadId !== "string" || !UUID.test(data.threadId)))) throw new Error();
    message = data.message.trim();
    threadId = data.threadId ?? null;
    locale = data.locale === "en" ? "en" : "es";
    if (!message || message.length > 600) throw new Error();
  } catch { return Response.json({ error: "Escribe un mensaje de hasta 600 caracteres." }, { status: 400 }); }
  if (!shareableChatText(message)) {
    return Response.json({ error: "Quita los datos sensibles o enlaces ajenos a Apple Music antes de enviar." }, { status: 400 });
  }

  const user = await db.auth.getUser(token);
  if (user.error || !user.data.user) return Response.json({ error: "Vuelve a iniciar sesión." }, { status: 401 });

  const access = await loadUserAccess(db);
  const canCinemaBase = Boolean(access && can(access, "seerr", "search"));
  const musicAccess = Boolean(access && can(access, "apple_music", "download"));
  const cinemaAccess = Boolean(canCinemaBase && tmdbConfigured());

  // RLS and the explicit account filter limit context to the active, owned thread.
  let previous: { prompt: string; reply: string }[] = [];
  let entities: ThreadEntity[] = [];
  let shownCinemaKeys: string[] = [];

  if (threadId) {
    let history = db.from("chat_turns")
      .select("prompt,reply,cinema_recommendations,music_recommendations,job_id")
      .eq("thread_id", threadId).eq("user_id", user.data.user.id).not("reply", "is", null);
    if (!musicAccess) history = history.is("music_url", null).is("music_recommendations", null);
    const [historyRes, threadRes] = await Promise.all([
      history.order("created_at", { ascending: false }).order("id", { ascending: false }).limit(6),
      db.from("chat_threads").select("working_entities").eq("id", threadId).eq("user_id", user.data.user.id).maybeSingle(),
    ]);
    const rows = (historyRes.data ?? []) as ThreadTurnSnapshot[];
    previous = rows.flatMap((row) => row.reply ? [{ prompt: row.prompt, reply: row.reply }] : []);
    shownCinemaKeys = buildThreadWorkingMemory(rows).shownCinemaKeys;

    const storedEntities = !threadRes.error ? readThreadEntities(threadRes.data?.working_entities) : [];
    entities = sanitizeEntitiesForPrompt(
      storedEntities.length ? storedEntities : deriveEntitiesFromTurns(rows),
      musicAccess,
    );
  }

  // Reserve the turn before opening SSE or contacting Gemini. SQL checks permission and quota.
  const started = await db.rpc("start_chat_turn", { p_thread_id: threadId, p_prompt: message });
  if (started.error) {
    if (started.error.code === "42501") return Response.json({ error: "Tu cuenta no tiene acceso a esa conversación." }, { status: 403 });
    if (started.error.code === "PT429") return Response.json({ error: "Llegaste al límite de mensajes. Inténtalo más tarde." }, { status: 429 });
    return Response.json({ error: "No se pudo guardar el mensaje." }, { status: 503 });
  }
  const turn = started.data as { thread_id: string; turn_id: string };

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      const emit = (event: string, data: Record<string, unknown>) => {
        if (closed || request.signal.aborted) return;
        try { controller.enqueue(formatSse(event, data)); } catch { closed = true; }
      };
      const finish = () => {
        if (closed) return;
        closed = true;
        try { controller.close(); } catch { /* Already closed. */ }
      };

      void (async () => {
        emit("start", { threadId: turn.thread_id, turnId: turn.turn_id });
        const signal = AbortSignal.any([request.signal, AbortSignal.timeout(25_000)]);

        try {
          const report = oracleReporter(db);
          const result = await runGateAgent({
            apiKey,
            db,
            turnId: turn.turn_id,
            message,
            previous,
            entities,
            shownCinemaKeys,
            permissions: {
              canCinema: canCinemaBase,
              canCinemaRecommend: cinemaAccess,
              canMusic: musicAccess,
              canMusicRecommend: musicAccess,
            },
            locale,
            signal,
            report,
            onStatus: (status) => emit("status", status),
          });

          // Persist even if the client disconnected mid-turn so chat_turns.reply is never left NULL.
          if (request.signal.aborted && !result.reply && !result.deferred.musicProposal) {
            const interrupted = "La solicitud se interrumpió antes de completar la respuesta. Puedes volver a intentarlo.";
            try {
              await db.rpc("finish_chat_turn", { p_turn_id: turn.turn_id, p_reply: interrupted, p_query: null });
            } catch { /* Best effort. */ }
            finish();
            return;
          }

          // Strictly post-loop persistence (Guardrails #3 & #4).
          if (result.deferred.musicProposal) {
            const proposal = await db.rpc("propose_chat_music", {
              p_turn_id: turn.turn_id,
              p_url: result.deferred.musicProposal.url,
              p_formats: result.deferred.musicProposal.formats,
            });
            if (proposal.error) {
              await db.rpc("finish_chat_turn", {
                p_turn_id: turn.turn_id,
                p_reply: "No se pudo preparar el trabajo de Música. Revisa el permiso o inténtalo desde Música.",
                p_query: null,
              });
            }
          } else {
            const unified = await db.rpc("gate_finish_turn", {
              p_turn_id: turn.turn_id,
              p_reply: result.reply,
              p_cinema: result.cinema,
              p_music: result.music,
              p_query: result.deferred.mediaSearchQuery ?? null,
            });

            if (unified.error?.code === "PT429") {
              const quotaErr = queueError(unified.error, "No se pudo enviar la búsqueda a Media.");
              await db.rpc("finish_chat_turn", { p_turn_id: turn.turn_id, p_reply: quotaErr, p_query: null });
              emit("error", { threadId: turn.thread_id, turnId: turn.turn_id, error: quotaErr });
              finish();
              return;
            } else if (unified.error) {
              emit("error", {
                threadId: turn.thread_id,
                turnId: turn.turn_id,
                error: "Se guardó el mensaje, pero no se pudo completar la respuesta.",
              });
              finish();
              return;
            }
          }

          // Persist updated Thread Entity Registry.
          if (result.entities.length) {
            try {
              await db.rpc("gate_save_working_entities", {
                p_thread_id: turn.thread_id,
                p_entities: result.entities,
              });
            } catch { /* Best effort. */ }
          }

          // Persist concise thread summary title on Turn 1.
          if (result.suggestedTitle) {
            try {
              await db.rpc("gate_set_thread_title", {
                p_thread_id: turn.thread_id,
                p_title: result.suggestedTitle,
              });
            } catch { /* Best effort. */ }
          }

          if (request.signal.aborted) {
            finish();
            return;
          }

          if (result.degraded) {
            emit("degraded", {
              threadId: turn.thread_id,
              turnId: turn.turn_id,
              ...(result.suggestedTitle ? { title: result.suggestedTitle } : {}),
              notice: result.degradedNotice ?? "Se muestran resultados verificados parciales.",
            });
          } else {
            emit("done", {
              threadId: turn.thread_id,
              turnId: turn.turn_id,
              ...(result.suggestedTitle ? { title: result.suggestedTitle } : {}),
            });
          }
        } catch {
          const fallback = request.signal.aborted
            ? "La solicitud se interrumpió antes de completar la respuesta. Puedes volver a intentarlo."
            : "Gemini no respondió. Tu mensaje quedó guardado. Puedes volver a intentarlo o buscar desde Media.";
          try {
            await db.rpc("finish_chat_turn", { p_turn_id: turn.turn_id, p_reply: fallback, p_query: null });
          } catch { /* Best effort. */ }
          emit("error", { threadId: turn.thread_id, turnId: turn.turn_id, error: fallback });
        } finally {
          finish();
        }
      })();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "private, no-store, no-transform",
      Connection: "keep-alive",
    },
  });
}
