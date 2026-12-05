export {};

declare const Deno: {
  env: { get(name: string): string | undefined };
  serve(handler: (request: Request) => Response | Promise<Response>): unknown;
};

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Cache-Control": "no-store",
};

function json(body: { error: string } | { username: string }, status = 200) {
  return Response.json(body, { status, headers: cors });
}

function apiKey(name: string, legacy: string): string | undefined {
  const keys = JSON.parse(Deno.env.get(name) ?? "{}") as Record<string, string>;
  return keys.default || Deno.env.get(legacy);
}

Deno.serve(async (request) => {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  if (request.method !== "POST") return json({ error: "Método no permitido." }, 405);
  const authorization = request.headers.get("authorization");
  if (!authorization || !/^Bearer [^\s]+$/.test(authorization)) return json({ error: "Inicia sesión de nuevo." }, 401);
  if (Number(request.headers.get("content-length")) > 512) return json({ error: "Token inválido." }, 400);

  try {
    const url = Deno.env.get("SUPABASE_URL");
    const publicKey = apiKey("SUPABASE_PUBLISHABLE_KEYS", "SUPABASE_ANON_KEY");
    const secret = apiKey("SUPABASE_SECRET_KEYS", "SUPABASE_SERVICE_ROLE_KEY");
    if (!url || !publicKey || !secret) return json({ error: "La conexión aún no está configurada." }, 503);

    const caller = { apikey: publicKey, Authorization: authorization, "Content-Type": "application/json" };
    const identity = await fetch(url + "/auth/v1/user", { headers: caller, signal: AbortSignal.timeout(5000) });
    if (!identity.ok) return json({ error: "Inicia sesión de nuevo." }, 401);
    const { id } = await identity.json();
    const access = await fetch(url + "/rest/v1/rpc/muse_history_settings", {
      method: "POST", headers: caller, body: "{}", signal: AbortSignal.timeout(5000),
    });
    if (!access.ok || typeof id !== "string") return json({ error: "No se pudo comprobar tu acceso a The Muse." }, 403);

    // Read only a small request and keep the token in memory for validation.
    const body = await request.text();
    if (body.length > 512) return json({ error: "Token inválido." }, 400);
    const payload = JSON.parse(body);
    const token = payload?.token;
    if (typeof token !== "string" || !/^[a-zA-Z0-9_-]{16,128}$/.test(token)) {
      return json({ error: "Copia el token que aparece en Ajustes de ListenBrainz." }, 400);
    }
    const check = await fetch("https://api.listenbrainz.org/1/validate-token", {
      headers: { Authorization: `Token ${token}` }, redirect: "error", signal: AbortSignal.timeout(6000),
    });
    if (!check.ok) return json({ error: "ListenBrainz no respondió. Inténtalo en unos minutos." }, 502);
    const result = await check.json();
    if (result.valid !== true || typeof result.user_name !== "string") {
      return json({ error: "ListenBrainz rechazó el token. Comprueba que lo copiaste completo." }, 400);
    }
    const headers: Record<string, string> = { apikey: secret, "Content-Type": "application/json" };
    if (!secret.startsWith("sb_secret_")) headers.Authorization = `Bearer ${secret}`;
    const saved = await fetch(url + "/rest/v1/rpc/muse_bind_listenbrainz", {
      method: "POST", headers, body: JSON.stringify({ p_user: id, p_name: result.user_name }),
      signal: AbortSignal.timeout(5000),
    });
    if (!saved.ok) return json({ error: "No se pudo guardar el vínculo. Inténtalo de nuevo." }, 502);
    return json({ username: result.user_name });
  } catch {
    return json({ error: "No se pudo vincular ListenBrainz. Inténtalo de nuevo." }, 502);
  }
});
