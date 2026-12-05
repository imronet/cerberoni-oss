<img src="../../public/cerberoni-192.png" width="56" height="56" alt="" />

[Español](../card-engine.md) · **English**

# Card Engine

**All workflows kneel. (Eventually.)** The Card Engine is the set of shared primitives that builds every CERBERONI mosaic. Each screen decides what to display inside its cards; the mosaic controls placement, scrolling, expansion, and motion.

## Choosing the right primitive

| Primitive | Use it for |
| --- | --- |
| [`WorkspaceMosaic`](../../app/workspace-mosaic.tsx) | Placing the welcome header in `intro`, primary workspace in `primary`, auxiliary cards in `side`, and optional `composer` (scoped to the left primary column on desktop and fixed at the bottom on mobile). |
| [`WorkspaceWelcome`](../../app/workspace-ui.tsx) | Rendering the module emblem, title, and concise subtitle with unified top-left alignment and bottom divider. |
| [`WorkspaceCard`](../../app/workspace-card.tsx) | Wrapping a section with title, summary (`children`), and full detail (`expanded`). Use `variant="list"` (default) for lists, `variant="stream"` for conversations/searches/submissions, and `compact` for empty states or short intrinsic-height cards. |
| [`WorkspaceStream`](../../app/workspace-mosaic.tsx) | Top-down scrollable stream with inner scrollbar breathing room (`scrollbar-gutter: stable`). Short content starts cleanly under its heading without dead black voids; pass `latestKey` only in chronological streams that should auto-scroll on overflow. |
| [`WorkspaceMediaItem`](../../app/workspace-media-item.tsx) | Place featured artwork beside its content. The artwork scales with each card, defaults to a square, and accepts an optional `overlay` control in the lower corner. |
| `.workspace-rec-grid` / `.reveal-text` / `.reveal-card` ([`app/globals.css`](../../app/globals.css)) | Container-query adaptive recommendation grid (2 columns at `>= 560 px`, 1 column on narrow/mobile views; max 4 cards per chat turn) and accessible CSS entrance reveals (gradient text sweep and staggered card fade-in under `prefers-reduced-motion: no-preference`). |
| [`WorkspaceFlow` & `WorkspaceComposer`](../../app/workspace-ui.tsx) | Wrapping flow views. Inside mosaics pass the composer via `WorkspaceMosaic.composer`; reserve `WorkspaceFlow.dock` for non-mosaic views such as Library. |
| [`WorkspaceLibrary`](../../app/workspace-library.tsx) | Browsing visual (`mode="grid"`) or tabular (`mode="list"`) collections with a horizon-aligned header (left segmented tabs, telemetry count, right sort/filter pills) paired with the bottom `WorkspaceComposer` (no duplicate top search bar). On desktop (`>= 768 px`) clicking a poster opens an inline full-width detail panel (`#141414`, `#262626` border, top caret) directly beneath the active row via `ResizeObserver`; on mobile (`< 768 px`) it opens an accessible sheet modal (`createPortal`, `inert`, `Esc`, focus return). |

Inside a card, `children` renders the initial summary (either a node or `({ expand, canExpand }) => ReactNode` when an inline action opens the expanded detail with focus return) while `expanded` renders the **+** full-mosaic detail dialog. `actions` places header controls (refresh, delete thread, favorite) alongside **+**.

## The 5 Architectural Laws of the Card Engine

1. **Horizon & seam alignment (desktop):** `.sidebar-brand` and `.workspace-bar` share `--topbar-height` (`58px` desktop, `52px` mobile) so borders meet at an exact corner without step offsets; the desktop anchored composer omits redundant top borders against the sidebar footer. In two-column mosaics (`>= 1040 px`), the top edge of `intro` (compact horizontal hero on the left) aligns with the first `side` card on the right. Streams (`WorkspaceStream`) start top-left beneath their heading; conversation actions live in `actions` next to `+`.
2. **Anchored composer (Gestalt proximity):** pass `WorkspaceComposer` through `WorkspaceMosaic.composer` so it stays bound to the left primary column without spanning beneath right-hand widgets. Input controls (format picker, active summary) group next to the field. On mobile (`< 1040 px`), the composer stays full-width fixed at the bottom with `safe-area-inset-bottom` and iOS `visualViewport` keyboard handling.
3. **Unified surface & accent hierarchy (Mythic Signal 02):** strictly two structural surface levels: pure black canvas (`--bg: #000000`) and dark card (`--card: #111111` with `1px solid --border: #262626`); inset sub-blocks use `--sidebar` (`#0a0a0a`). Primary submit buttons (`.dock-submit`) use bone (`--text` on `--bg`) across all modules; coral (`#FF5A3A`) is reserved for focus, active states, and identity signals. Scrollable containers inherit the thin dark scrollbar (`#262626` on transparent track).
4. **Honest density & list grammar:** desktop `side` cards use intrinsic height (`flex: 0 0 auto`) with clean auxiliary-column scrolling to avoid dead voids or clipped rows. Dense discovery cards (`Discover cinema`, `Discover music`) span full auxiliary width. Conversational cards use `.workspace-rec-grid` (2x2 from `560 px`, max 4 items per chat turn). Right-aligned bubbles belong strictly to user chat turns (`.chat-user`); non-conversational lists align left. Same-list filters (`All | In progress | Failed` in The Archive) live as inline segments with live counts rather than separate empty cards.
5. **Navigation and sub-view consistency.** `WorkspaceShell` shows the module and sub-view. At 640 px and wider, it also shows the `CERBERONI` root. Sub-views in the same module share the top-left header anchor and place tabs or segments at the top. On narrow screens, dense filters and Settings tabs scroll horizontally.

## Responsive behavior

| Desktop (`>= 1040 px`) | Single-column (`< 1040 px`) |
| --- | --- |
| Welcome, primary workspace, and composer on the left. Auxiliary cards stacked cleanly on the right. | Welcome and primary workspace on top. `side` cards collapse beneath; full-width composer fixed at the bottom. |
| Auxiliary cards size intrinsically to their content with clean vertical scrolling. | Tap a card header to open its preview (one open at a time) with **+** in the header. |
| Primary stream starts at the top and scrolls internally only on overflow. | Primary stream uses remaining viewport height and yields space when a preview opens. |

**+** opens the detail inside the mosaic on desktop and in a full-viewport sheet above the composer in the single-column layout. Focus moves to the close button and returns to **+** after pressing **Esc** or the close button. Opening animations honor `prefers-reduced-motion`.

Grouped data cards in `WorkspaceLibrary` use a single column below 640 px and their summaries can span multiple lines. Data cards can receive an item accent through `accentColor`. The accent appears on the card and mobile sheet borders. Hover lighting requires a device with hover support and a fine pointer.

## Where it is used

In **The Cinema → Explore**, `WorkspaceMediaItem` with `scale="compact"` and `ratio="poster"` places the 2:3 poster beside the last-watched metadata. The Muse uses `WorkspaceComposer.inlineEnd` with `WorkspacePopover` to open formats upward and restore focus on Escape. In **The Treasury → Ledger**, `WorkspaceLibrary` is the mosaic's primary content and the mosaic owns the sole composer.

| Screen | Primary content | Auxiliary cards |
| --- | --- | --- |
| [**The Gate**](../../app/chat-panel.tsx) | Conversation stream + 2x2 grounded cards + anchored composer | Recent activity on top and compact The Beast telemetry below |
| [**The Cinema -> Explore**](../../app/cinema-dashboard.tsx) | Search stream + anchored composer | Your cinema on top, Discover cinema full-width in the middle, Latest downloads (or Recent requests) below |
| [**The Cinema -> Library**](../../app/library-panel.tsx) | `WorkspaceLibrary` (`mode="grid"`): 2:3 poster grid (`Movies \| TV Shows`), desktop inline row expansion / mobile accessible sheet, and bottom `WorkspaceComposer` for instant filtering | No artificial side column |
| [**The Muse**](../../app/music-dashboard.tsx) | Recent submissions (left-aligned) + anchored composer | Your listening (with Favorites) on top, Discover music full-width below |
| [**The Archive**](../../app/activity-panel.tsx) | `WorkspaceLibrary` (`mode="list"`): `All \| Cinema \| Music \| Queries` tabs, status filters, day grouping, and bottom search. Desktop inline detail and mobile sheet. | No artificial side column |
| [**The Treasury -> Ledger**](../../app/treasury/ledger-view.tsx) | `WorkspaceLibrary` (`mode="list"`) + accounting search `WorkspaceComposer` | The Sentinel (scroll-capped `Pending \| Possible duplicates` inbox) and Channels and coverage |

[CERBERONI Architecture](architecture.md) · [Homeserver Guide](homeserver.md) · [Listening History & Discovery](muse-listening-history.md) · [QA Guide](qa.md)
