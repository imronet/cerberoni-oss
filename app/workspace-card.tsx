"use client";

import { ChevronDown, Plus, X } from "lucide-react";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { fmt } from "@/lib/i18n";
import { useI18n } from "./i18n-provider";
import { useMosaicExpansion, useMosaicSide } from "./workspace-mosaic";
import { useWorkspaceSheet } from "./workspace-sheet";

function cardOrigin(tile: HTMLElement | null, layer: HTMLElement): string {
  if (!tile) return "none";
  const area = layer.getBoundingClientRect();
  const source = tile.getBoundingClientRect();
  if (!area.width || !area.height) return "none";
  // A scrolled tile can be partly outside the mosaic on a small screen.
  const left = Math.max(0, Math.min(source.left - area.left, area.width));
  const top = Math.max(0, Math.min(source.top - area.top, area.height));
  const scaleX = Math.max(.01, (Math.min(source.right - area.left, area.width) - left) / area.width);
  const scaleY = Math.max(.01, (Math.min(source.bottom - area.top, area.height) - top) / area.height);
  return `translate(${left}px, ${top}px) scale(${scaleX}, ${scaleY})`;
}

export type WorkspaceCardControls = {
  expand: () => void;
  canExpand: boolean;
};

export default function WorkspaceCard({ title, children, expanded, actions, dismiss, expandLabel, variant = "list", compact = false, fluid = false, className }: {
  title: string;
  children: ReactNode | ((controls: WorkspaceCardControls) => ReactNode);
  expanded: ReactNode;
  actions?: ReactNode;
  expandLabel?: string;
  dismiss?: { label: string; run: () => void };
  variant?: "list" | "stream";
  compact?: boolean;
  fluid?: boolean;
  className?: string;
}) {
  const id = useId();
  const { t } = useI18n();
  const mosaic = useMosaicExpansion();
  const collapsible = useMosaicSide();
  const layer = mosaic?.layer;
  const mobile = mosaic?.mobile ?? false;
  const setActiveCard = mosaic?.setActiveCard;
  const setPreviewCard = mosaic?.setPreviewCard;
  const open = mosaic?.activeCard === id;
  const previewOpen = mosaic?.previewCard === id;
  const tile = useRef<HTMLElement>(null);
  const panel = useRef<HTMLElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const lastOpener = useRef<HTMLElement | null>(null);
  const restoreFocus = useRef(false);
  const [origin, setOrigin] = useState("none");
  useWorkspaceSheet(open && mobile, closeButton);

  function expand() {
    if (!layer || !mosaic || mosaic.activeCard !== null) return;
    lastOpener.current = document.activeElement instanceof HTMLElement ? document.activeElement : trigger.current;
    setOrigin(mobile ? "none" : cardOrigin(tile.current, layer));
    mosaic.setActiveCard(id);
  }

  const contract = useCallback(() => {
    restoreFocus.current = true;
    setActiveCard?.(null);
  }, [setActiveCard]);

  useLayoutEffect(() => {
    if (open && !mobile) closeButton.current?.focus({ preventScroll: true });
    else if (!open && restoreFocus.current) {
      restoreFocus.current = false;
      const target = lastOpener.current && lastOpener.current.isConnected ? lastOpener.current : trigger.current;
      lastOpener.current = null;
      target?.focus({ preventScroll: true });
    }
  }, [mobile, open]);

  useEffect(() => {
    if (!open || dismiss) return;
    function handleEscape(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.defaultPrevented || document.querySelector("dialog[open]")) return;
      if (!mobile && (!(event.target instanceof Node) || !panel.current?.contains(event.target))) return;
      event.preventDefault();
      contract();
    }
    document.addEventListener("keydown", handleEscape);
    return () => document.removeEventListener("keydown", handleEscape);
  }, [contract, dismiss, mobile, open]);

  useEffect(() => () => {
    // Permission changes can remove a tile while its detail is open.
    setActiveCard?.((active) => active === id ? null : active);
    setPreviewCard?.((preview) => preview === id ? null : preview);
  }, [id, setActiveCard, setPreviewCard]);

  return <section ref={tile} className={["card", "workspace-card", `workspace-card-${variant}`, className].filter(Boolean).join(" ")}
    aria-labelledby={id} data-compact={compact || undefined} data-fluid={fluid || undefined} data-preview-closed={collapsible && !previewOpen || undefined}
    onKeyDown={dismiss ? (event) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      dismiss.run();
    } : undefined}>
    <div className="workspace-card-heading">
      <h2 id={id}>{collapsible ? <>
        <span className="workspace-card-title">{title}</span>
        <button className="workspace-card-preview-toggle" type="button" aria-expanded={previewOpen}
          aria-controls={`${id}-preview`} onClick={() => setPreviewCard?.((current) => current === id ? null : id)}>
          <span>{title}</span><ChevronDown size={17} aria-hidden />
        </button>
      </> : title}</h2>
      <div className="workspace-card-actions">
        {actions}
        <button ref={trigger} className="icon-button outline" type="button" aria-label={expandLabel ?? fmt(t.common.expandCard, { title })}
          title={expandLabel}
          aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? `${id}-expanded` : undefined} disabled={!layer}
          onClick={expand}><Plus size={17} aria-hidden /></button>
        {dismiss && <button className="icon-button outline workspace-card-dismiss" type="button" aria-label={dismiss.label}
          title={dismiss.label} onClick={dismiss.run}><X size={17} aria-hidden /></button>}
      </div>
    </div>
    {(() => {
      const rendered = typeof children === "function" ? children({ expand, canExpand: Boolean(layer) }) : children;
      return collapsible ? <div className="workspace-card-preview" id={`${id}-preview`}>{rendered}</div> : rendered;
    })()}
    {open && layer && createPortal(
      <section ref={panel} id={`${id}-expanded`} className={`workspace-card-expanded workspace-card-expanded-${variant}`}
        data-mobile-sheet={mobile || undefined} role="dialog" aria-modal={mobile || undefined}
        aria-labelledby={`${id}-expanded-title`} style={{ "--card-origin": origin } as CSSProperties}>
        <header className="workspace-card-expanded-heading">
          <h2 id={`${id}-expanded-title`}>{title}</h2>
          <button ref={closeButton} className={dismiss ? "icon-button outline workspace-card-dismiss" : "icon-button outline"} type="button"
            aria-label={dismiss?.label ?? fmt(t.common.closeCard, { title })} title={dismiss?.label}
            onClick={dismiss?.run ?? contract}><X size={19} aria-hidden /></button>
        </header>
        <div className="workspace-card-expanded-scroll">
          <div className="workspace-card-expanded-content">{expanded}</div>
        </div>
      </section>, mobile ? document.body : layer)}
  </section>;
}
