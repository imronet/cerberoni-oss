<img src="../public/cerberoni-192.png" width="56" height="56" alt="" />

**Español** · [English](en/card-engine.md)

# Card Engine

**All workflows kneel. (Eventually.)** El Card Engine es el conjunto de componentes que arma los mosaicos de CERBERONI. Cada pantalla decide qué contar en sus tarjetas. El mosaico se encarga de dónde aparecen, cómo se desplazan y cómo se amplían.

## Qué pieza usar

| Pieza | Úsala para |
| --- | --- |
| [`WorkspaceMosaic`](../app/workspace-mosaic.tsx) | Organizar la bienvenida en `intro`, el contenido principal en `primary`, las tarjetas auxiliares en `side` y el composer opcional en `composer` (acotado a la columna primaria en escritorio y fijo abajo en móvil). |
| [`WorkspaceWelcome`](../app/workspace-ui.tsx) | Poner el símbolo del módulo, el título y una descripción breve. El mosaico y las subvistas le dan la división inferior y la alineación arriba-izquierda. |
| [`WorkspaceCard`](../app/workspace-card.tsx) | Darle título, resumen y detalle a un bloque. Usa `variant="list"` para listados (por defecto), `variant="stream"` para conversaciones, búsquedas o envíos recientes, y `compact` para estados vacíos o listas cortas con altura intrínseca. |
| [`WorkspaceStream`](../app/workspace-mosaic.tsx) | Mostrar un flujo desplazable de arriba hacia abajo con margen interno frente a la barra de desplazamiento (`scrollbar-gutter: stable`). El contenido corto inicia pegado al encabezado sin huecos vacíos; pasa `latestKey` solo en flujos cronológicos que deban bajar automáticamente al desbordar. |
| [`WorkspaceMediaItem`](../app/workspace-media-item.tsx) | Presentar una carátula destacada junto al contenido. El tamaño responde al ancho de cada tarjeta, la proporción predeterminada es cuadrada y `overlay` permite colocar un control en la esquina inferior. |
| `.workspace-rec-grid` / `.reveal-text` / `.reveal-card` ([`app/globals.css`](../app/globals.css)) | Grilla adaptativa por Container Query (2 columnas desde `560 px`, 1 columna en vistas estrechas; máximo 4 tarjetas por turno en chat) y revelaciones CSS accesibles (barrido degradado en texto y fundido escalonado en tarjetas bajo `prefers-reduced-motion: no-preference`). |
| [`WorkspaceFlow` y `WorkspaceComposer`](../app/workspace-ui.tsx) | Envolver vistas de flujo. En mosaicos pasa el composer en `WorkspaceMosaic.composer`; reserva `WorkspaceFlow.dock` para vistas sin mosaico como Biblioteca. |
| [`WorkspaceLibrary`](../app/workspace-library.tsx) | Explorar colecciones visuales (`mode="grid"`) o tabulares (`mode="list"`) con encabezado alineado al horizonte (pestañas izquierda, telemetría de conteo, píldoras de orden/filtro derecha) emparejado con `WorkspaceComposer` abajo (sin buscador superior duplicado). En escritorio (`>= 768 px`) abre un panel de detalle inline a ancho completo (`#141414`, borde `#262626`, caret superior) justo debajo de la fila del póster seleccionado usando `ResizeObserver`; en móvil (`< 768 px`) usa un sheet modal accesible (`createPortal`, `inert`, `Esc`, retorno de foco). |

En una tarjeta, `children` es lo que se ve de entrada (puede ser un nodo o una función `({ expand, canExpand }) => ReactNode` cuando un botón del resumen abre el detalle con retorno de foco) y `expanded` es el detalle del botón **+**. `actions` agrega controles al encabezado (como actualizar, eliminar conversación o marcar un favorito). `compact` evita que una tarjeta vacía o corta se estire en la columna auxiliar de escritorio. `className` queda para ajustes acotados del panel. La pantalla aporta los datos, decide qué acciones ofrecer y conserva el estado que deba compartirse entre resumen y detalle.

## Las 5 leyes arquitectónicas del Card Engine

1. **Alineación de horizonte y costuras (escritorio):** `.sidebar-brand` y `.workspace-bar` comparten `--topbar-height` (`58px` en escritorio, `52px` en móvil) para que sus líneas horizontales se crucen en un ángulo exacto sin escalones; el compositor anclado de escritorio no agrega un `border-top` que choque contra el pie del sidebar. En mosaicos de dos columnas (`>= 1040 px`), el borde superior de `intro` (Hero horizontal compacto a la izquierda) y la primera tarjeta de `side` (derecha) comparten la misma coordenada Y. Los flujos (`WorkspaceStream`) nacen arriba-izquierda bajo su encabezado sin huecos negros vacíos; las acciones de conversación (como eliminar hilo) viven en `actions` del encabezado junto a `+`.
2. **Composer anclado (proximidad Gestalt):** en mosaicos de dos columnas, `WorkspaceComposer` pasa por `WorkspaceMosaic.composer` para quedar acotado a la columna primaria izquierda sin cruzar por debajo de los widgets auxiliares derechos. Los controles de entrada (como selector de formatos y resumen activo en The Muse) se agrupan junto al campo. En móvil (`< 1040 px`) el composer permanece fijo al pie a ancho completo con `safe-area-inset-bottom` y soporte de teclado iOS (`visualViewport`).
3. **Jerarquía unificada de superficies y acentos (Mythic Signal 02):** solo dos niveles estructurales: lienzo negro (`--bg: #000000`) y tarjeta oscura (`--card: #111111` con borde `1px solid --border: #262626`); los sub-bloques internos empotrados usan `--sidebar` (`#0a0a0a`). El botón principal del composer (`.dock-submit`) usa hueso (`--text` sobre `--bg`) en todos los módulos; coral (`#FF5A3A`) se reserva para foco, estados activos e indicadores. Las áreas con scroll heredan la barra delgada oscura (`#262626` sobre track transparente).
4. **Densidad honesta y gramática de listas:** las tarjetas de `side` en escritorio usan altura intrínseca (`flex: 0 0 auto`) con desplazamiento limpio en la columna auxiliar cuando supera el alto disponible, evitando vacíos muertos y cortes de filas. Las tarjetas densas de descubrimiento (`Descubre cine`, `Descubre música`) ocupan el ancho completo de la columna auxiliar. Las burbujas alineadas a la derecha pertenecen únicamente a turnos de usuario en chat (`.chat-user`); las listas no conversacionales (como `Envíos recientes`) se alinean a la izquierda sin duplicarse lado a lado. Los filtros de estado de una misma lista (como `Todos | En curso | Con errores` en The Archive) viven como segmentos integrados con contador en lugar de tarjetas vacías separadas.
5. **Consistencia de navegación y subvistas.** La barra superior (`WorkspaceShell`) muestra el módulo y la subvista. Desde 640 px también muestra la raíz `CERBERONI`. Las subvistas del mismo módulo mantienen el encabezado anclado arriba a la izquierda y sitúan sus pestañas o segmentos en la parte superior. En pantallas estrechas, los filtros densos y las pestañas de Ajustes se desplazan en carriles horizontales.

## Cómo se adapta

| Escritorio desde 1040 px | Vista de una columna por debajo de 1040 px |
| --- | --- |
| Bienvenida, contenido principal y composer a la izquierda. Tarjetas auxiliares abiertas a la derecha de arriba a abajo. | Bienvenida y contenido principal arriba. Las tarjetas de `side` aparecen plegadas debajo y el composer queda fijo al pie a ancho completo. |
| Las tarjetas auxiliares con `compact` usan altura adaptativa; el resto reparte el alto libre y se desplaza por dentro. | Toca el título para abrir una vista previa. Solo se abre una a la vez. El **+** aparece en su encabezado. |
| El flujo principal nace arriba y se desplaza por dentro solo cuando supera el alto disponible. | El flujo principal toma la altura libre y cede espacio cuando se abre una vista previa. La barra inferior sigue visible. |

**+** abre el detalle dentro del mosaico en escritorio y en un sheet de pantalla completa sobre el composer en la vista de una columna. El foco pasa al botón de cierre y vuelve al botón **+** al cerrar con **Esc** o con el botón. Las animaciones de apertura respetan `prefers-reduced-motion`.

En `WorkspaceLibrary`, los grupos de datos usan una sola columna por debajo de 640 px y sus resúmenes admiten varias líneas. Las tarjetas de datos pueden recibir un acento por elemento mediante `accentColor`. El acento aparece en el borde de la tarjeta y del sheet móvil. El realce al pasar el puntero requiere un dispositivo con hover y puntero preciso.

## Dónde verlo en uso

En **The Cinema → Explorar**, `WorkspaceMediaItem` con `scale="compact"` y `ratio="poster"` muestra el póster 2:3 junto a los datos de Última vista. The Muse usa `WorkspaceComposer.inlineEnd` con `WorkspacePopover` para abrir los formatos hacia arriba y devolver el foco al cerrar con Esc. En **The Treasury → Libro Mayor**, `WorkspaceLibrary` vive como contenido primario del mosaico y el mosaico posee el único composer.

| Pantalla | Contenido principal | Tarjetas auxiliares |
| --- | --- | --- |
| [**The Gate**](../app/chat-panel.tsx) | Conversación + composer anclado | Actividad reciente arriba y telemetría compacta de The Beast abajo |
| [**The Cinema → Explorar**](../app/cinema-dashboard.tsx) | Búsqueda + composer anclado | Tu cine arriba, Descubre cine a ancho completo en el centro y Últimas descargas (o Pedidos recientes) compacta debajo. |
| [**The Cinema → Biblioteca**](../app/library-panel.tsx) | `WorkspaceLibrary` (`mode="grid"`): grilla 2:3 de pósters (`Películas \| Series`), expansión inline por fila en escritorio / sheet accesible en móvil y `WorkspaceComposer` inferior para filtrado instantáneo. | Sin columna auxiliar artificial. |
| [**The Muse**](../app/music-dashboard.tsx) | Envíos recientes (alineados a la izquierda) + composer anclado | Tu escucha (con Favoritos) arriba y Descubre música a ancho completo debajo. |
| [**The Archive**](../app/activity-panel.tsx) | `WorkspaceLibrary` (`mode="list"`): pestañas `Todo \| Cine \| Música \| Consultas`, filtro de estado, agrupación por día y búsqueda inferior. Detalle inline en escritorio y sheet en móvil. | Sin columna auxiliar artificial. |
| [**The Treasury → Libro Mayor**](../app/treasury/ledger-view.tsx) | `WorkspaceLibrary` (`mode="list"`) + `WorkspaceComposer` de búsqueda contable | The Sentinel (bandeja acotada con pestañas `Pendientes \| Posibles duplicados`) y Canales y cobertura |

## Arma tu primera pantalla

Este ejemplo va dentro de un panel que ya prepara `intro`, su formulario `dock`, el contenido de `messages` y las dos vistas de actividad.

```tsx
<WorkspaceFlow id="chat-title" title="Chat">
  <WorkspaceMosaic
    intro={intro}
    composer={dock}
    primary={
      <WorkspaceCard
        title="Conversación"
        variant="stream"
        actions={headerActions}
        expanded={<WorkspaceStream latestKey={latestKey}>{messages}</WorkspaceStream>}
      >
        <WorkspaceStream latestKey={latestKey}>{messages}</WorkspaceStream>
      </WorkspaceCard>
    }
    side={
      <WorkspaceCard title="Actividad reciente" compact={isEmpty} expanded={activityDetail}>
        {activitySummary}
      </WorkspaceCard>
    }
  />
</WorkspaceFlow>
```

Para una lista, usa `workspace-list` en el cuerpo. Para poner dos tarjetas juntas, colócalas en un `div` con la clase `workspace-mosaic-pair` dentro de `side`. Mantén los estilos específicos del módulo en su propia clase y reutiliza los colores, bordes y radios compartidos. [Estilos del proyecto](../app/globals.css)

Los nombres y textos de marca viven juntos para que puedas reutilizarlos en otro panel. [`lib/branding.ts`](../lib/branding.ts)

## Qué probar en el preview

- En escritorio (`1440p` y `1080p`), verifica el cruce exacto entre el header del sidebar y el topbar (abierto y colapsado), el composer acotado a la columna izquierda y que las tarjetas derechas se ajusten a su contenido sin vacíos muertos ni filas cortadas.
- En móvil (`<= 760px`), abre y cierra dos tarjetas auxiliares. Comprueba que la vista previa cambie de tarjeta y que el campo de entrada permanezca fijo abajo.
- Abre el detalle con **+** y vuelve con **Esc**. Comprueba que el foco regrese al botón que lo abrió y prueba también con movimiento reducido.
- Revisa **The Cinema → Biblioteca** y **The Archive**: encabezados anclados arriba-izquierda, segmentos de filtro arriba y breadcrumbs completos en el topbar.

[Arquitectura de CERBERONI](architecture.md) · [Guía del Homeserver](homeserver.md) · [Historial y Descubrimiento](muse-listening-history.md) · [Guía de QA](qa.md)
