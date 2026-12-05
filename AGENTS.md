# CERBERONI | Reglas de ingeniería para agentes

## Arquitectura

1. **Presentación y orquestación.** Vercel ejecuta Next.js 16, React 19 y TypeScript. La UI y las rutas API viven en `app/` y la lógica compartida en `lib/`.
2. **Control.** Supabase Postgres 17 es la base objetivo para identidad Google OAuth (PKCE), permisos por operación, RLS, RPCs, cuotas y colas. Aplica migraciones SQL incrementales en `server/`.
3. **Ejecución.** The Beast usa Ubuntu 24.04 LTS en un Intel Pentium N3530. Los workers recogen trabajo desde Supabase por HTTPS saliente. Mantén las colas pull-only y evita abrir puertos de entrada para CERBERONI.

- Implementa validación, titularidad, permisos y cuotas en las rutas API y en SQL mediante RPCs y RLS. Mantén también los flujos deterministas y las confirmaciones humanas en código tipado o SQL.
- Limita The Garden a cuentas con permisos explícitos por operación. Para una futura superficie The Outer Gate, usa un despliegue Vercel independiente y copias explícitamente publicadas y revocables.
- Excluye de Git, logs y respuestas los tokens, credenciales, direcciones privadas de LAN, llaves SSH, correos ajenos, enlaces de vinculación y otros datos privados.

## Herramientas y validación

Usa Node.js 24 como en CI y la versión de pnpm fijada en `package.json`. Ejecuta estas comprobaciones para cambios de aplicación:

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
pnpm build
```

- Para cambios de workers, ejecuta `python -m unittest discover -s server/music -p "test_*.py"` y `python -m unittest discover -s server/library -p "test_*.py"` según corresponda. Sigue `.github/workflows/ci.yml` para las dependencias de CI.
- Aplica disciplina **delete-on-replace**: al reemplazar o migrar un módulo, ruta, helper, unidad o instalador, elimina de inmediato las copias muertas y los fallbacks obsoletos tras confirmar cero llamadores vivos.
- Aplica estándares **ISTQB** en pruebas: particionamiento de equivalencia, valores límite y cobertura basada en riesgo siempre sobre los módulos productivos reales (nunca sobre copias muertas), con cero llamadas externas de pago en CI.
- Preserva UTF-8 estricto (cero mojibake `?` en cadenas en español o inglés, verificado por prueba automática) y mantén cero emojis en código, scripts, SQL, pruebas, logs, commits, PRs y documentación.

## Frontend y Card Engine

- Resuelve layout, estado de interacción y accesibilidad en los primitivos compartidos del Card Engine antes de añadir parches por pantalla. Aplica las cinco leyes de `docs/card-engine.md` con `WorkspaceMosaic`, `WorkspaceCard`, `WorkspaceLibrary` y `WorkspaceComposer`.
- Reutiliza `app/workspace-library.tsx` con `mode="grid"` para colecciones visuales y `mode="list"` para vistas tabulares. Pasa acentos por elemento con `accentColor` y `--wl-item-accent`. Excluye `.workspace-library-tile` de los estilos compartidos para tarjetas de datos y preserva los pósters de The Cinema.
- Usa los tokens oscuros de Mythic Signal 02 en `app/globals.css`. Conserva el fondo `--bg` (`#000000`), las tarjetas `--card` (`#111111`) y los bordes y acentos compartidos.
- Por debajo de 640 px, usa una columna para grupos de datos, permite que el texto largo se ajuste y evita el desbordamiento horizontal de la página. Acota el desplazamiento horizontal a los controles que lo necesiten, conserva áreas táctiles utilizables y reserva los efectos hover para punteros precisos con hover.
- Conserva el detalle inline en escritorio y el sheet modal accesible en móvil. Inhabilita el fondo del modal, enfoca su control de cierre, permite cerrar con `Esc`, devuelve el foco al disparador y respeta `prefers-reduced-motion`.
- Mantén paridad ES/EN del 100 % para texto visible y etiquetas accesibles en `lib/i18n/es.ts` y `lib/i18n/en.ts`. Actualiza ambas traducciones en el mismo cambio.

## The Inner Sanctum y The Treasury

- Exige propietario y MFA `aal2` en SQL con `homelab_private.require_inner_sanctum()` o `treasury.assert_owner_aal2()`. Mantén `InnerSanctumGate` en UI y `requireOwnerAal2()` en `app/api/treasury/`. Conserva `Cache-Control: private, no-store` para Treasury y chat en `next.config.ts`.
- Prefiere el **patrón RPC directo de 1 salto** (`getSupabase().rpc(...)` + `assert_owner_aal2()` / `require_inner_sanctum()`) para flujos solo de propietario; reserva los Route Handlers de Next.js para webhooks, operaciones `service_role`, proxies externos con rate limit o emisión de tokens.
- Antes de crear una migración SQL sobre una función compartida, inspecciona siempre la definición más reciente en `server/` para no sobrescribir ni degradar cambios de migraciones posteriores.
- Mantén `treasury` fuera de los esquemas expuestos por PostgREST. Conserva RLS `AS RESTRICTIVE` para imponer propietario y MFA `aal2`, junto a políticas `AS PERMISSIVE` de alcance mínimo por operación.
- En `server/treasury/`, conserva RPCs `SECURITY DEFINER` con `set search_path = ''`, referencias calificadas por esquema y permisos mínimos. Ejecuta `treasury.assert_owner_aal2()` antes de acceder a datos financieros.
- Preserva la partida doble append-only en unidades menores `BIGINT`. El débito es positivo y el crédito negativo. Cuadra cada asiento por moneda y corrige importes mediante asientos de reverso. Usa `America/Bogota` para las fechas contables y sus períodos.
- Realiza toda aritmética financiera de forma determinista en SQL o código tipado, sin flotantes ni llamadas a LLM. Parsea PDF y XLSX en el navegador y solo en RAM. Envía únicamente filas estructuradas y validadas tras la confirmación del usuario. Mantén los archivos originales y las contraseñas en el dispositivo.

## The Oracle

- Usa `runBoundedOracleLoop` en `lib/oracle.ts`. Conserva límites de rondas, llamadas, tokens y tiempo, así como la cancelación y los timeouts por herramienta.
- Expón solo herramientas de lectura dentro del bucle. Difiere las escrituras, descargas y borrados a flujos deterministas después del bucle, con las confirmaciones que correspondan. Desde chat, consulta disponibilidad en Supabase y deriva la ejecución a las colas. Evita llamadas síncronas a The Beast o Seerr.
- Aplica sanitización Anti-IPI con `sanitizeToolOutput` de `lib/gate/sanitize.ts` antes de devolver contenido externo al modelo. Construye tarjetas a partir de artefactos verificados.
- Filtra el texto compartible con `shareableChatText` de `lib/gemini.ts` y excluye por defecto datos privados del contexto. Bloquea el envío de datos personales, financieros o sensibles a Gemini Free Tier, incluido `ORACLE_FREE_API_KEY`. Ante incertidumbre sobre los datos o el plan de destino, bloquea el envío.

## Workers y acceso a The Beast

- Reserva el Single Global Slot a pedidos de Apple Music en `public.music_jobs` mediante `homelab_private.try_start_music_job()`. Conserva la ejecución independiente de Media, Disco, Biblioteca y la sincronización local de Jellyfin, sin cooldowns largos artificiales. Serializa las entregas de Telegram entre sí.
- En `server/telegram/telegram_worker.py`, revalida el destino con `destination()` y la RPC `worker_telegram_destination` antes de cada envío.
- Usa únicamente `ssh cerberoni-ag-inspect` para tamaños y SHA-256 de Media y `ssh cerberoni-ag-ops` para subcomandos de `sudo /usr/local/sbin/cerberoni-workers` permitidos en `.agents/rules/pentium-workers.md`. Mantén fuera del alcance `.env`, `~/.ssh`, `/DATA` y cualquier otro uso de `sudo`. Un `deploy` requiere confirmación explícita del propietario. Después, verifica `status` y `logs`.

## Git, releases y documentación

- Sincroniza `main` por fast-forward y crea una rama dedicada antes de editar. Usa Conventional Commits y abre un PR para revisión manual. Evita commits y push directo a `main`. Revisa el diff y deja `git status` limpio tras el trabajo autorizado.
- Mantén SemVer FE y BE en `lib/version.ts`. Sincroniza FE con `package.json` y ambas versiones con `README.md` y `README.en.md` al publicar un release.
- Cuando cambie el comportamiento, actualiza la documentación canónica afectada y su espejo en el mismo PR. Los pares son `README.md` / `README.en.md` y las guías de `docs/` / `docs/en/`.
- Alinea el plan de refactors amplios o el prototipo de un rediseño antes de implementarlo. Consulta las reglas de dominio en `.agents/rules/` y la skill `.agents/skills/cerberoni-architect/SKILL.md`.
