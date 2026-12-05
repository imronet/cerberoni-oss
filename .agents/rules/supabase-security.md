---
trigger: glob
globs: "server/**/*.sql, server/music/muse-listenbrainz-link.ts"
description: "Reglas de seguridad, RLS, SECURITY DEFINER y gestión de migraciones en Supabase para CERBERONI."
---

# Reglas de seguridad y base de datos en Supabase

## Row Level Security (RLS) y principio de mínimo privilegio

- Toda tabla con datos de usuario, historial, colas o configuración en `public` o `homelab_private` debe tener RLS activado y políticas explícitas de aislamiento por cuenta (`auth.uid()`).
- Nunca confiar en comprobaciones exclusivas del frontend o del LLM. La habilitación de cuenta, permisos por operación (`homelab_private.has_permission`), titularidad y cuotas deben aplicarse en políticas RLS, funciones RPC y Edge Functions.
- Revocar permisos por defecto (`revoke all ... from public, anon, authenticated`) en funciones y tablas internas, otorgando `execute` o acceso solo al rol estrictamente necesario (`authenticated` o `service_role`).
- Proteger cachés compartidas internas (como `homelab_private.itunes_catalog_cache` mediante `muse_itunes_cache_set`) con validación de clave exclusiva de servidor (mismo digest SHA-256 que `oracle_record_usage`) para impedir envenenamiento de caché por clientes `authenticated` arbitrarios.
- Al incorporar dominios sensibles nuevos (por ejemplo operaciones financieras), aislar sus credenciales y permisos mínimos respecto a los workers de Media y Música.

## Funciones `SECURITY DEFINER` y cola compartida

- Toda función `SECURITY DEFINER` debe declarar explícitamente `set search_path = ''` (o un `search_path` mínimo controlado) y calificar completamente todos los objetos con su esquema (`public.*`, `homelab_private.*`).
- Validar todos los argumentos de entrada dentro de la RPC antes de escribir o consultar y lanzar errores controlados con `errcode` consistente (`42501`, `22023`, `PT429`).
- Preservar el **Single Global Slot exclusivo para Música** (`homelab_private.try_start_music_job()` con `pg_try_advisory_xact_lock(918202, 2)` en `server/security/06-music-only-single-slot.sql`) en `claim_music_job()` para garantizar un único pedido de Apple Music a la vez entre todos los usuarios. Permitir que `claim_next_job()` (Media/Disco/Biblioteca) y `worker_claim_telegram_delivery()` (serializada solo entre entregas de Telegram vía `pg_advisory_xact_lock(724031, 1)`) corran en paralelo sin quedar bloqueadas por Música, y evitar cooldowns largos en RPCs locales como `cinema_request_jellyfin_sync()` (15 s anti-doble-clic).

## Identidad, autorización y step-up MFA (AAL2)

- Mantener separadas las tres capas de acceso:
  1. **Identidad:** Google OAuth con PKCE y hook de alta restringido a cuentas admitidas.
  2. **Autorización:** roles y permisos explícitos por cuenta y operación verificados en SQL (`homelab_private.has_permission`).
  3. **Step-up MFA (AAL2) activo:** `The Throne` / Administración ya exige propietario y verificación `aal2` en SQL mediante `homelab_private.require_inner_sanctum()` / `mfa_aal2()` (`server/cerberoni/04-inner-sanctum-mfa.sql`) junto al gate reutilizable `app/inner-sanctum-gate.tsx`. Toda función, RPC o política nueva para **The Inner Sanctum** debe exigir igualmente propietario y `aal2`; nunca degradar ni omitir esta comprobación.

## Migraciones seguras y estado vivo del esquema

- **Patrón RPC directo de 1 salto:** para flujos autenticados solo de propietario (The Inner Sanctum / The Treasury), invoca RPCs `SECURITY DEFINER` directamente desde el cliente con `getSupabase().rpc(...)` protegidas por `assert_owner_aal2()` / `require_inner_sanctum()` y RLS `AS RESTRICTIVE`. Reserva los Route Handlers de Next.js para webhooks entrantes, uso de `service_role`, emisión/rotación de tokens o proxies hacia APIs externas (con validación JWT `getUser(token)` -> `401` y rate limiting).
- **Seguridad de migraciones (anti-clobber):** nunca ejecutar resets destructivos ni sobrescribir a ciegas funciones compartidas desde migraciones antiguas. Antes de emitir un `create or replace function` nuevo, inspecciona con `git grep` la definición más reciente en todo `server/` para preservar todos los invariantes ya desplegados.
- Nunca ejecutar resets destructivos de base de datos ni reejecutar a ciegas scripts SQL históricos de `server/`.
- Antes de crear o aplicar cambios SQL, inventariar el estado real del esquema vivo en Supabase (siguiendo el patrón de `server/auth/00-check-current-auth.sql`).
- Envolver cada migración en una transacción (`begin; set local search_path = ''; ... commit;`), documentar su orden de dependencias respecto a migraciones previas y evitar modificaciones destructivas irreversibles sin respaldo y verificación previa.
- Preservar UTF-8 estricto (cero `?` por tildes o `·`) y cero emojis en comentarios SQL, mensajes de excepción o código de Edge Functions.
