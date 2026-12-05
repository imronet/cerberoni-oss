"use client";

import { ChevronDown, X } from "lucide-react";
import {
  Fragment,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { computeInlineRowSlot, type WorkspaceLibraryMode } from "@/lib/workspace-library";
import { WorkspaceFlow } from "./workspace-ui";
import { useWorkspaceMediaQuery, useWorkspaceSheet } from "./workspace-sheet";

export interface WorkspaceLibraryTab<T extends string = string> {
  id: T;
  label: string;
  badge?: number | string;
}

export interface WorkspaceLibrarySort<S extends string = string> {
  badge?: number;
  id: S;
  label: string;
}

export interface WorkspaceLibraryGroup<Item> {
  id: string;
  title: string;
  count?: number;
  summary?: ReactNode;
  collapsible?: boolean;
  collapsed?: boolean;
  onToggleCollapse?: () => void;
  items: readonly Item[];
}

type TileMeta = {
  selected: boolean;
  onToggle: () => void;
  buttonRef: (el: HTMLButtonElement | null) => void;
  style?: CSSProperties;
};

function accentStyle(accentColor?: string): CSSProperties | undefined {
  return accentColor ? { "--wl-item-accent": accentColor } as CSSProperties : undefined;
}

function measureGridColumns(grid: HTMLElement | null): number {
  if (!grid || typeof window === "undefined") return 1;
  const template = window.getComputedStyle(grid).gridTemplateColumns;
  if (!template || template === "none") return 1;
  const count = template.trim().split(/\s+/).filter(Boolean).length;
  return Math.max(1, count);
}

function LibraryGridBand<Item>({
  items,
  getKey,
  selectedKey,
  isMobile,
  detailId,
  title,
  closeLabel,
  detailTitle,
  accentColor,
  renderTile,
  renderDetail,
  onToggle,
  bindTrigger,
  closeDetail,
}: {
  items: readonly Item[];
  getKey: (item: Item) => string;
  selectedKey: string | null;
  isMobile: boolean;
  detailId: string;
  title: string;
  closeLabel: string;
  detailTitle?: (item: Item) => string;
  accentColor?: (item: Item) => string | undefined;
  renderTile?: (item: Item, meta: TileMeta) => ReactNode;
  renderDetail?: (item: Item, meta: { close: () => void; mobile: boolean }) => ReactNode;
  onToggle: (key: string) => void;
  bindTrigger: (key: string) => (el: HTMLButtonElement | null) => void;
  closeDetail: () => void;
}) {
  const gridRef = useRef<HTMLDivElement>(null);
  const [columns, setColumns] = useState(4);

  useEffect(() => {
    const grid = gridRef.current;
    if (!grid || isMobile) return;
    const sync = () => setColumns(measureGridColumns(grid));
    sync();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(sync);
    observer.observe(grid);
    return () => observer.disconnect();
  }, [isMobile, items.length]);

  const selectedIndex = selectedKey !== null ? items.findIndex((item) => getKey(item) === selectedKey) : -1;
  const selectedItem = selectedIndex >= 0 ? items[selectedIndex] : null;
  const slot = !isMobile && selectedItem
    ? computeInlineRowSlot(selectedIndex, items.length, columns)
    : null;

  return (
    <div ref={gridRef} className="workspace-library-grid">
      {items.map((item, index) => {
        const key = getKey(item);
        const selected = key === selectedKey;
        const showInlineAfter = Boolean(slot && slot.insertAfterIndex === index && selectedItem && renderDetail);
        return <Fragment key={key}>
          {renderTile?.(item, {
            selected,
            onToggle: () => onToggle(key),
            buttonRef: bindTrigger(key),
            style: accentStyle(accentColor?.(item)),
          })}
          {showInlineAfter && selectedItem && renderDetail && (
            <section
              id={detailId}
              className="workspace-library-inline-detail"
              role="region"
              aria-label={detailTitle ? detailTitle(selectedItem) : title}
              style={{ "--caret-x": `${slot!.caretPercent}%` } as CSSProperties}
            >
              <button
                type="button"
                className="icon-button outline workspace-library-inline-close"
                aria-label={closeLabel}
                title={closeLabel}
                onClick={closeDetail}
              >
                <X size={16} aria-hidden />
              </button>
              {renderDetail(selectedItem, { close: closeDetail, mobile: false })}
            </section>
          )}
        </Fragment>;
      })}
    </div>
  );
}

export default function WorkspaceLibrary<
  Item,
  TabId extends string = string,
  SortId extends string = string,
>({
  id,
  title,
  mode = "grid",
  tabs,
  activeTab,
  onTabChange,
  tabsLabel,
  sorts,
  activeSort,
  onSortChange,
  sortsLabel,
  headerActions,
  scrollHeader,
  telemetry,
  items,
  groups,
  getKey,
  getGroupLabel,
  accentColor,
  selectedKey,
  onSelect,
  renderTile,
  renderRow,
  renderDetail,
  composer,
  headerNotice,
  footer,
  loading = false,
  loadingState,
  emptyState,
  closeLabel,
  detailTitle,
  className,
}: {
  id: string;
  title: string;
  mode?: WorkspaceLibraryMode;
  tabs: readonly WorkspaceLibraryTab<TabId>[];
  activeTab: TabId;
  onTabChange: (tab: TabId) => void;
  tabsLabel: string;
  sorts?: readonly WorkspaceLibrarySort<SortId>[];
  activeSort?: SortId;
  onSortChange?: (sort: SortId) => void;
  sortsLabel?: string;
  headerActions?: ReactNode;
  scrollHeader?: boolean;
  telemetry?: string;
  items: readonly Item[];
  groups?: readonly WorkspaceLibraryGroup<Item>[];
  getKey: (item: Item) => string;
  getGroupLabel?: (item: Item) => string;
  accentColor?: (item: Item) => string | undefined;
  selectedKey: string | null;
  onSelect: (key: string | null) => void;
  renderTile?: (item: Item, meta: TileMeta) => ReactNode;
  renderRow?: (
    item: Item,
    meta: { selected: boolean; onToggle: () => void; buttonRef: (el: HTMLButtonElement | null) => void },
  ) => ReactNode;
  renderDetail?: (item: Item, meta: { close: () => void; mobile: boolean }) => ReactNode;
  composer?: ReactNode;
  headerNotice?: ReactNode;
  footer?: ReactNode;
  loading?: boolean;
  loadingState?: ReactNode;
  emptyState?: ReactNode;
  closeLabel: string;
  detailTitle?: (item: Item) => string;
  className?: string;
}) {
  const detailId = useId();
  const sheetCloseRef = useRef<HTMLButtonElement>(null);
  const triggerRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const lastTriggerKey = useRef<string | null>(null);
  const isMobile = useWorkspaceMediaQuery("(max-width: 767px)");

  const visibleItems = useMemo(
    () => (groups ? groups.flatMap((group) => group.items) : items),
    [groups, items],
  );
  const selectedIndex = selectedKey !== null ? visibleItems.findIndex((item) => getKey(item) === selectedKey) : -1;
  const selectedItem = selectedIndex >= 0 ? visibleItems[selectedIndex] : null;

  const closeDetail = useCallback(() => {
    const keyToRestore = selectedKey ?? lastTriggerKey.current;
    onSelect(null);
    if (keyToRestore) {
      requestAnimationFrame(() => {
        triggerRefs.current.get(keyToRestore)?.focus({ preventScroll: true });
      });
    }
  }, [onSelect, selectedKey]);

  // Collapse on Escape for both inline desktop panel and mobile sheet.
  useEffect(() => {
    if (!selectedItem) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      // Do not intercept Escape if a native <dialog> (e.g. DeleteReview) is open above.
      if (document.querySelector("dialog[open]")) return;
      event.preventDefault();
      closeDetail();
    }
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [selectedItem, closeDetail]);

  const mobileSheetOpen = Boolean(isMobile && selectedItem && renderDetail);
  useWorkspaceSheet(mobileSheetOpen, sheetCloseRef);
  const rail = scrollHeader ? " mobile-scroll-rail" : "";

  function bindTrigger(key: string) {
    return (element: HTMLButtonElement | null) => {
      if (element) triggerRefs.current.set(key, element);
      else triggerRefs.current.delete(key);
    };
  }

  function handleToggle(key: string) {
    if (selectedKey === key) {
      closeDetail();
    } else {
      lastTriggerKey.current = key;
      onSelect(key);
    }
  }

  return <WorkspaceFlow id={id} title={title} dock={composer}>
    <div className={["workspace-library", className].filter(Boolean).join(" ")} aria-live="polite">
      <header className="workspace-library-header">
        <div className="workspace-library-header-left">
          {tabs.length > 0 && <div className={`segments workspace-library-tabs${rail}`} role="group" aria-label={tabsLabel}>
            {tabs.map((tab) => (
              <button key={tab.id} type="button" aria-pressed={activeTab === tab.id}
                onClick={() => { if (activeTab !== tab.id) onTabChange(tab.id); }}>
                <span>{tab.label}</span>
                {tab.badge !== undefined && <span className="workspace-library-tab-count">{tab.badge}</span>}
              </button>
            ))}
          </div>}
          {telemetry && <p className="workspace-library-telemetry">{telemetry}</p>}
        </div>
        {((sorts && sorts.length > 0 && onSortChange) || headerActions) && (
          <div className="workspace-library-header-right">
            {sorts && sorts.length > 0 && onSortChange && (
              <div className={`segments workspace-library-sorts${rail}`} role="group" aria-label={sortsLabel ?? title}>
                {sorts.map((option) => (
                  <button key={option.id} type="button" aria-pressed={activeSort === option.id}
                    onClick={() => { if (activeSort !== option.id) onSortChange(option.id); }}>
                    <span>{option.label}</span>
                    {option.badge !== undefined && <span className="workspace-library-tab-count">{option.badge}</span>}
                  </button>
                ))}
              </div>
            )}
            {headerActions && <div className="workspace-library-actions">{headerActions}</div>}
          </div>
        )}
      </header>

      {headerNotice}

      {loading ? (loadingState ?? null) : !visibleItems.length ? (emptyState ?? null) : mode === "grid" ? (
        groups ? (
          <div className="workspace-library-bands">
            {groups.map((group) => {
              const bandCount = group.count ?? group.items.length;
              const isCollapsed = Boolean(group.collapsible && group.collapsed);
              return (
                <section key={group.id} className="workspace-library-band" aria-labelledby={`band-${group.id}`}>
                  {group.collapsible ? (
                    <button
                      id={`band-${group.id}`}
                      type="button"
                      className="workspace-library-band-header is-collapsible"
                      aria-expanded={!isCollapsed}
                      onClick={group.onToggleCollapse}
                    >
                      <span className="workspace-library-band-title">
                        <ChevronDown
                          size={14}
                          className={`workspace-library-band-chevron${isCollapsed ? " is-collapsed" : ""}`}
                          aria-hidden
                        />
                        <span>{group.title}</span>
                        <span className="workspace-library-band-count">{bandCount}</span>
                      </span>
                      {group.summary && <span className="workspace-library-band-summary">{group.summary}</span>}
                    </button>
                  ) : (
                    <header id={`band-${group.id}`} className="workspace-library-band-header">
                      <span className="workspace-library-band-title">
                        <span>{group.title}</span>
                        <span className="workspace-library-band-count">{bandCount}</span>
                      </span>
                      {group.summary && <span className="workspace-library-band-summary">{group.summary}</span>}
                    </header>
                  )}

                  {!isCollapsed && (
                    <LibraryGridBand
                      items={group.items}
                      getKey={getKey}
                      selectedKey={selectedKey}
                      isMobile={isMobile}
                      detailId={detailId}
                      title={title}
                      closeLabel={closeLabel}
                      detailTitle={detailTitle}
                      accentColor={accentColor}
                      renderTile={renderTile}
                      renderDetail={renderDetail}
                      onToggle={handleToggle}
                      bindTrigger={bindTrigger}
                      closeDetail={closeDetail}
                    />
                  )}
                </section>
              );
            })}
          </div>
        ) : (
          <LibraryGridBand
            items={items}
            getKey={getKey}
            selectedKey={selectedKey}
            isMobile={isMobile}
            detailId={detailId}
            title={title}
            closeLabel={closeLabel}
            detailTitle={detailTitle}
            accentColor={accentColor}
            renderTile={renderTile}
            renderDetail={renderDetail}
            onToggle={handleToggle}
            bindTrigger={bindTrigger}
            closeDetail={closeDetail}
          />
        )
      ) : (
        <div className="workspace-library-list">
          {items.map((item, index) => {
            const key = getKey(item);
            const selected = key === selectedKey;
            const groupLabel = getGroupLabel?.(item);
            const prevGroupLabel = index > 0 ? getGroupLabel?.(items[index - 1]) : undefined;
            const showGroupHeading = Boolean(groupLabel && groupLabel !== prevGroupLabel);
            return <Fragment key={key}>
              {showGroupHeading && <h3 className="workspace-library-group-heading">{groupLabel}</h3>}
              {renderRow?.(item, {
                selected,
                onToggle: () => handleToggle(key),
                buttonRef: bindTrigger(key),
              })}
              {!isMobile && selected && renderDetail && (
                <section
                  id={detailId}
                  className="workspace-library-inline-detail workspace-library-list-detail"
                  role="region"
                  aria-label={detailTitle ? detailTitle(item) : title}
                >
                  <button
                    type="button"
                    className="icon-button outline workspace-library-inline-close"
                    aria-label={closeLabel}
                    title={closeLabel}
                    onClick={closeDetail}
                  >
                    <X size={16} aria-hidden />
                  </button>
                  {renderDetail(item, { close: closeDetail, mobile: false })}
                </section>
              )}
            </Fragment>;
          })}
        </div>
      )}

      {footer}
    </div>

    {mobileSheetOpen && selectedItem && renderDetail && typeof document !== "undefined" && createPortal(
      <div className="workspace-library-sheet-backdrop" onClick={(event) => {
        if (event.target === event.currentTarget) closeDetail();
      }}>
        <div
          className="workspace-library-sheet"
          data-accented={Boolean(accentColor) || undefined}
          style={accentStyle(accentColor?.(selectedItem))}
          role="dialog"
          aria-modal="true"
          aria-label={detailTitle ? detailTitle(selectedItem) : title}
        >
          <header className="workspace-library-sheet-heading">
            <h2>{detailTitle ? detailTitle(selectedItem) : title}</h2>
            <button
              ref={sheetCloseRef}
              type="button"
              className="icon-button outline"
              aria-label={closeLabel}
              onClick={closeDetail}
            >
              <X size={18} aria-hidden />
            </button>
          </header>
          <div className="workspace-library-sheet-body">
            {renderDetail(selectedItem, { close: closeDetail, mobile: true })}
          </div>
        </div>
      </div>,
      document.body,
    )}
  </WorkspaceFlow>;
}
