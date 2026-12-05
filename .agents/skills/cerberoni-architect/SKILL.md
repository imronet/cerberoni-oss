---
name: cerberoni-architect
description: >-
  Usa esta skill al diseñar nuevos módulos, refactorizar workers, rutas API o
  migraciones SQL, revisar Pull Requests o auditar confiabilidad, seguridad y
  rendimiento en CERBERONI (homelab-requests). Complementa AGENTS.md y
  .agents/rules/*.md con estándares técnicos atemporales y un checklist de
  revisión arquitectónica.
---

# CERBERONI Architect

Guía técnica reutilizable para diseño, refactorización y revisión de cambios en CERBERONI. Da por aplicadas las reglas base de `AGENTS.md` y `.agents/rules/*.md`, y define los estándares de ingeniería para mantener la plataforma confiable, segura y mantenible en un homelab doméstico.

## 1. Filosofía de ingeniería y límites arquitectónicos

- **Inteligencia donde hace falta. Código en todo lo demás.** Todo flujo determinista (autorización, cuotas, validación de argumentos, FFmpeg/FFprobe, manejo de archivos y confirmaciones del usuario) pertenece a código tipado o SQL, nunca al LLM.
- **Reutilizar antes de añadir dependencias:** aprovechar Next.js, Supabase, `node:test`, stdlib de Python, los tokens de `app/globals.css` y el Card Engine antes de incorporar paquetes nuevos o abstracciones especulativas.
- **Escala doméstica sin sobreingeniería:** no introducir microservicios ni brokers adicionales. Preservar los invariantes estructurales:
  - **Single Global Slot exclusivo para The Forge (Música):** serialización global compartida entre todos los usuarios mediante `homelab_private.try_start_music_job()` (`pg_try_advisory_xact_lock(918202, 2)` en `server/security/06-music-only-single-slot.sql`) **exclusivamente para `public.music_jobs`** (un trabajo de audio/FFmpeg a la vez para no saturar los recursos del servidor). Las operaciones locales —Media (`disk_status`, `search_media`, `request_media`, `library_*`), entregas de The Courier (serializadas solo entre sí) y sincronización local de Jellyfin— pueden ejecutarse en paralelo sin cooldowns largos innecesarios.
  - **Verificación de destino en The Courier:** revalidar el destino vinculado de Telegram antes de cada envío individual.
  - **Límites de confianza:** `The Garden` (módulos invitados aislados por cuenta), `The Inner Sanctum` (solo propietario con MFA `aal2` activo en SQL vía `homelab_private.require_inner_sanctum()` o `treasury.assert_owner_aal2()`, RLS `AS RESTRICTIVE`, `requireOwnerAal2()` en `/api/treasury/*` y `app/inner-sanctum-gate.tsx`; esquema `treasury` excluido de PostgREST, contabilidad append-only en `BIGINT` con signo estricto Débito `+` / Crédito `-`) y `The Outer Gate` (despliegue público separado leyendo únicamente copias explícitamente publicadas y revocables).
  - **Frontera de privacidad de IA:** nunca enviar historiales privados, perfiles personales derivados ni datos sensibles a Gemini Free Tier.
  - **Núcleos compartidos reutilizables:** extender descubrimiento sobre `lib/discovery/core.ts`, bucles agénticos acotados sobre `runBoundedOracleLoop` (`lib/oracle.ts`), herramientas poka-yoke y sanitización Anti-IPI sobre `lib/gate/sanitize.ts`, memoria de entidades del hilo sobre `lib/gate/context.ts`, autenticación de rutas API sobre `lib/server-auth.ts` y navegación/pestañas sobre `lib/workspace-navigation.ts`.
  - **Invariantes de agentes acotados (The Oracle / The Gate v3):** cero herramientas de escritura, descarga o borrado dentro del bucle (solo lectura + acciones diferidas post-bucle); cero llamadas síncronas a Seerr/The Beast dentro del bucle (usar solo consultas SQL `<15 ms` como `gate_homelab_availability` para mantener baja latencia); preservar `candidates[0].content` íntegro con `thoughtSignature`, omitir `store` en REST `v1beta:generateContent` e incluir `functionResponse.id` solo cuando el `functionCall` entrante trajo `id`; sanitizar toda salida externa con `sanitizeToolOutput` (`<= 12` ítems, `<= 2,000` bytes, sin HTML ni Unicode invisible `U+E0000..U+E007F`); construir tarjetas exclusivamente desde `verifiedArtifacts` (Grounded Card Collector).

## 2. Estándar de resiliencia para workers (Python / Pentium N3530)

- **Clasificación explícita de errores:** separar siempre errores transitorios (red, DNS, timeout, HTTP `429` y `5xx`) de errores permanentes (HTTP `4xx` salvo `429`, permisos revocados, payload o archivo inválido). En Python `HTTPError` hereda de `URLError`; nunca atrapar ambos dentro de un bucle de reintentos sin límite.
- **Reintentos acotados y reconciliación segura:** aplicar tope de intentos con backoff exponencial y jitter para fallos transitorios. Persistir estado local mínimo (como acuses) y reconciliar al reconectar para que ni el Single Global Slot de Música ni las colas de Media/Telegram queden retenidos indefinidamente en `running`, `sending` o `cleaning`.
- **Operaciones locales sin fricción innecesaria:** evitar cooldowns largos en operaciones puramente locales en LAN (como consulta de disco, biblioteca o sincronización de Jellyfin, que corre cada minuto con fingerprint SHA-256 para omitir escrituras redundantes en Supabase). Reservar cooldowns estrictos y la serialización global compartida a trabajos pesados de audio (FFmpeg) y a APIs externas con rate limit (ListenBrainz).
- **Timeouts y acotación de recursos obligatorios:** toda llamada HTTP, `subprocess.run` e invocación de FFmpeg/FFprobe debe llevar `timeout` explícito, `stdin=subprocess.DEVNULL`, lista de argumentos (sin `shell=True`) y límites acordes al N3530 (`-threads 1`, `-filter_threads 1`, `-protocol_whitelist file,pipe`).
- **Cero fugas de disco:** toda carpeta temporal o de staging creada por un trabajo debe garantizar su limpieza en fallos o resultados parciales (`try/finally` o reconciliación segura), verificando `is_symlink()` y `shutil.rmtree.avoids_symlink_attacks`.
- **Manejo atómico y seguro de archivos:** escribir archivos de estado con `NamedTemporaryFile` + `fsync` + `os.replace`, y validar archivos regulares sin enlaces duros inesperados (`st_nlink == 1`) antes de leer o publicar.
- **Tolerancia a cortes en Wi-Fi 2.4 GHz:** los bucles principales deben capturar errores transitorios de red hacia Supabase y reintentar con backoff en lugar de abortar el proceso (`SystemExit`). Las unidades `systemd` deben resistir caídas breves sin quedar en `failed` permanente (`StartLimitIntervalSec=0` junto a `RestartSec` conservador), manteniendo intacto el endurecimiento (`ProtectSystem=strict`, `InaccessiblePaths`, `PrivateDevices`, `NoNewPrivileges`).

## 3. Estándar de defensa en profundidad y SQL (Supabase / The Covenant)

- **Autorización y cuotas en el backend y en SQL:** toda operación de lectura/escritura sensible, cuota y verificación de titularidad debe imponerse en políticas RLS, funciones `SECURITY DEFINER` con `set search_path = ''` y rutas API/Edge Functions, nunca solo en el frontend ni en instrucciones de prompt.
- **Patrón para acciones destructivas:** toda operación destructiva irreversible debe seguir el flujo verificado de cuatro pasos: snapshot del estado objetivo -> firma HMAC con vencimiento corto -> revalidación del estado antes de ejecutar -> ticket de un solo uso consumido en base de datos.
- **Precisión en lógica SQL y deduplicación:** revisar operadores de conjuntos y condiciones límite con rigor (por ejemplo, igualdad simétrica de arreglos JSONB requiere ambos operadores `@>` y `<@`).
- **Migraciones seguras:** nunca ejecutar resets destructivos ni reejecutar a ciegas SQL históricos. Inventariar primero el estado real del esquema vivo en Supabase y escribir migraciones incrementales, transaccionales (`begin; ... commit;`) y con revocación explícita de permisos a `public`, `anon` y `authenticated`.
- **Redacción de logs:** nunca registrar tokens, claves, credenciales, correos ajenos, enlaces de vinculación ni payloads privados en consola, `journalctl` ni logs de Vercel.

## 4. Estándar de frontend, estado y Card Engine (Next.js / Mythic Signal 02)

- **Cero polling zombi:** pausar intervalos y consultas periódicas cuando el panel no está activo (salvo seguimiento acotado de trabajos en curso si aporta aviso al usuario) y siempre cuando `document.visibilityState !== "visible"`, refrescando al recuperar visibilidad.
- **Inmunidad al desfase de reloj:** no comparar `Date.now()` del navegador directamente contra marcas de tiempo del servidor para detectar expiraciones o timeouts; usar desfase medido (`skew`) o reloj monotónico local (`performance.now()`) y considerar estados en vuelo (`sending`).
- **Card Engine declarativo, accesible y regido por sus 5 leyes (`docs/card-engine.md`):** construir paneles sobre `WorkspaceFlow`, `WorkspaceMosaic`, `WorkspaceCard`, `WorkspaceStream` y `WorkspaceLibrary` (`mode="grid" | "list"`, expansión inline por fila con `ResizeObserver` en escritorio + sheet modal accesible en móvil, emparejado con `WorkspaceComposer` inferior) aplicando siempre soluciones framework-first:
  1. **Horizonte desktop:** alinear el borde superior de `intro` (izquierda) y `side` (derecha), iniciar streams arriba sin huecos negros y colocar acciones de hilo en `actions` del encabezado junto a `+`.
  2. **Composer anclado:** pasar el composer por `WorkspaceMosaic.composer` para acotarlo a la columna primaria en escritorio, agrupar controles junto al input y conservar el dock inferior completo y seguro en móvil/iOS.
  3. **Superficies y acentos unificados:** respetar lienzo `--bg` (`#000000`) + tarjeta `--card` (`#111111` con borde `--border`), submit primario hueso en todos los composers y scrollbar delgado oscuro.
  4. **Densidad honesta y listas:** marcar tarjetas vacías o cortas con `compact`, dar ancho completo de columna auxiliar a tarjetas densas de descubrimiento, evitar listas duplicadas y reservar la alineación derecha solo a burbujas de usuario en chat.
  5. **Subvistas y navegación:** mostrar breadcrumbs completos (`subSection`), conservar encabezados anclados arriba-izquierda entre subvistas del mismo módulo y ubicar pestañas/segmentos en la zona superior.
  Respetar siempre `inert`, `createPortal`, cierre con `Esc`, retorno de foco y `prefers-reduced-motion`. La IA solo propone datos estructurados validados; nunca HTML arbitrario ni código ejecutable.
- **Modularidad pragmática:** mantener helpers de servidor ligeros para lógica transversal (como autenticación y `my_access` en `app/api/*`) y agrupar cada nuevo dominio en su propia subcarpeta bajo `app/` conforme crece la plataforma.

## 5. Pruebas pragmáticas y checklist de revisión

- **Pruebas ligeras sobre lógica crítica:** priorizar pruebas unitarias rápidas sin frameworks pesados:
  - Frontend/lib con `node:test` (`tests/*.test.mjs`): filtros de privacidad (`shareableChatText`), parser de intenciones, validación de formatos/cuotas, estimación de costos y parsers de payloads.
  - Workers con `unittest` (stdlib de Python): clasificación de errores transitorios vs. permanentes, limpieza de staging en fallos y recuperación sin salida abrupta.
- **Checklist antes de proponer o hacer merge de un PR:**
  1. **Alcance y simplicidad:** resuelve el problema real sin dependencias ni capas innecesarias y sigue la filosofía del proyecto.
  2. **Invariantes intactos:** conserva el Single Global Slot exclusivo para pedidos de Música, la paralelización limpia de operaciones locales sin cooldowns largos, la verificación de destino en Telegram, los límites de confianza y la privacidad frente a Gemini Free Tier.
  3. **Seguridad y SQL:** RLS habilitado, `SECURITY DEFINER` con `set search_path = ''`, permisos mínimos, cero secretos y migración incremental verificada contra el esquema vivo.
  4. **Resiliencia en The Beast:** timeouts explícitos, clasificación 4xx vs. transitorios, backoff con jitter, limpieza de temporales/staging y ruta clara de actualización/rollback en Ubuntu si cambia código de `server/`.
  5. **Frontend y calidad:** sin polling en segundo plano, sin bugs de desfase de reloj, accesibilidad del Card Engine, sus 5 leyes arquitectónicas y paleta Mythic Signal 02 respetadas.
  6. **Documentación y verificación:** actualizar los documentos canónicos afectados según `.agents/rules/documentation-standards.md` sin crear `.md` redundantes, ejecutar `pnpm typecheck`, `pnpm test`, `pnpm build` (o validar en Vercel Preview y con `unittest` en Python), confirmar cero emojis y enlaces válidos en el diff y abrir Pull Request dedicado (nunca push directo a `main`).
