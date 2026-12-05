---
trigger: glob
globs: "app/**/*.tsx, app/**/*.css, lib/branding.ts"
description: "Identidad visual Mythic Signal 02 y reglas del Card Engine para la interfaz de CERBERONI."
---

# Reglas de interfaz: Mythic Signal 02 y Card Engine

## Identidad visual: Mythic Signal 02 - Matter over Myth

- **Paleta de referencia y tokens CSS (`app/globals.css`):**
  - Negro base: `#000000` (`--bg`)
  - Superficies oscuras: referencia `#141414` (tokens activos en el proyecto: `--sidebar: #0a0a0a`, `--card: #111111`)
  - Carbón / bordes / superficies elevadas: `#262626` (`--border`, `--raised`)
  - Hueso (texto principal): `#EDE9DD` (`--text`)
  - Verde oscuro auxiliar: `#1B2421` (`--aux`)
  - Oxblood: `#8F1E26` (`--oxblood`)
  - Coral: `#FF5A3A` (`--coral`)
  - Magenta: `#D6267A` (`--magenta`)
- **Jerarquía de color:**
  - Reutilizar siempre las variables CSS definidas en `app/globals.css` antes de declarar colores literales nuevos.
  - Negro y hueso dominan la pantalla para garantizar lectura clara y descanso visual.
  - Coral (`#FF5A3A`) se reserva para realces, foco (`:focus-visible`), estados activos e indicadores de identidad.
  - Oxblood (`#8F1E26`), magenta (`#D6267A`) y verde oscuro (`#1B2421`) actúan como acentos secundarios contenidos.
- **Disciplina estética y legibilidad:**
  - Mantener tipografía limpia y legible (`Geist Sans` para texto y `Geist Mono` / `--font-telemetry` para etiquetas técnicas y telemetría).
  - Usar gradientes mínimos o nulos. Prohibido el glassmorphism excesivo, el neón constante o la decoración gratuita que reduzca la legibilidad.
  - Conservar accesibilidad operativa: foco visible, cierre con `Esc`, retorno de foco al disparador y respeto a `prefers-reduced-motion`.
- **Lenguaje y equilibrio entre lore y función:**
  - Centralizar nombres de marca y navegación en `lib/branding.ts` (`The Gate`, `The Cinema`, `The Muse`, `The Archive`, `The Throne`, `The Covenant`) acompañados siempre de rótulos funcionales claros en español.
  - No convertir la interfaz en un RPG medieval ni oscurecer acciones críticas tras jerga decorativa.
  - Cero emojis en componentes, textos visibles, etiquetas, comentarios o clases.

## Reglas del Card Engine y 5 Leyes Arquitectónicas

- Reutilizar las piezas existentes de `app/workspace-mosaic.tsx`, `app/workspace-card.tsx` y `app/workspace-ui.tsx`: `WorkspaceFlow`, `WorkspaceMosaic`, `WorkspaceWelcome`, `WorkspaceCard`, `WorkspaceStream` y `WorkspaceComposer`. Resolver problemas de layout primero en estos primitivos, nunca con parches aislados por pantalla.
- Diseñar cada tarjeta de forma declarativa, reutilizable y extensible:
  - `children` para el resumen inicial, `expanded` para la vista detallada (`+`), `actions` para controles del encabezado, `variant="list" | "stream"` y `compact` para estados vacíos o listas cortas.
  - Clases específicas del módulo acotadas sin romper el corte responsivo de `1040 px` (escritorio en dos zonas, móvil en una columna con vista previa plegable y barra inferior fija).
- **Ley 1 - Alineación de horizonte y costuras (escritorio):** sincronizar `.sidebar-brand` y `.workspace-bar` con `--topbar-height` para evitar cruces escalonados, omitir `border-top` redundante en `.workspace-mosaic-composer` de escritorio y alinear el borde superior (Y) de `intro` (Hero horizontal compacto) con la primera tarjeta de `side`. Los flujos (`WorkspaceStream`) nacen arriba-izquierda bajo su encabezado sin huecos vacíos; las acciones de conversación van en `actions` junto a `+`.
- **Ley 2 - Composer anclado (proximidad Gestalt):** en mosaicos de dos columnas pasar el composer por `WorkspaceMosaic.composer` para acotarlo a la columna primaria izquierda en escritorio (nunca a ancho completo debajo de widgets auxiliares derechos). Agrupar los controles de entrada (como formatos y resumen activo) junto al campo. Conservar el composer fijo a ancho completo en móvil y el soporte iOS (`safe-area-inset-bottom` y `visualViewport`).
- **Ley 3 - Superficies y acentos unificados:** mantener jerarquía estricta de dos niveles: lienzo `--bg` (`#000000`) y tarjeta `--card` (`#111111`) con borde `1px solid var(--border)` (`#262626`). Nunca sobrescribir tarjetas `.card` con `background: var(--bg)` ni mezclar rellenos dentro de la misma jerarquía; usar `--sidebar` (`#0a0a0a`) para sub-bloques empotrados. Unificar `.dock-submit` como botón primario hueso (`--text` sobre `--bg`) en todos los módulos y mantener el scrollbar delgado oscuro (`#262626`).
- **Ley 4 - Densidad honesta y gramática de listas:** dar altura intrínseca (`flex: 0 0 auto`) a las tarjetas de `side` en escritorio con scroll limpio en la columna auxiliar para evitar vacíos muertos o filas recortadas. Dar ancho completo de columna auxiliar a tarjetas interactivas densas (`Descubre cine`, `Descubre música`), usar `.workspace-rec-grid` (Container Query 2x2 desde `560 px`, máximo 4 ítems por turno en chat) para recomendaciones conversacionales con `scrollbar-gutter: stable` y margen interno en `WorkspaceStream`, consolidar filtros de una misma lista como segmentos con contador (como `The Archive`) y reservar la alineación derecha solo para turnos de usuario en chat (`.chat-user`). Las revelaciones de entrada (`.reveal-text` y `.reveal-card`) viven siempre dentro de `@media (prefers-reduced-motion: no-preference)`.
- **Ley 5 - Navegación y subvistas consistentes:** mostrar breadcrumbs completos en `WorkspaceShell` (`subSection`) para subvistas (`CERBERONI > The Cinema > Biblioteca`, `CERBERONI > The Throne > Administración`). Mantener anclaje arriba-izquierda consistente entre subvistas del mismo módulo y ubicar pestañas o segmentos en la zona superior cerca del encabezado, nunca sobre la barra inferior.
- **Frontera con IA:** La IA solo puede proponer datos estructurados y validados que el frontend renderiza mediante componentes del Card Engine. Nunca renderizar HTML arbitrario ni ejecutar código generado por modelos.
- **Controles y permisos:** Ocultar o deshabilitar controles según `lib/access.ts` para claridad de UX, recordando que la autorización real siempre vive en el backend y en Supabase.
