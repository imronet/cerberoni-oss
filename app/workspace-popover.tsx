"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";

export default function WorkspacePopover({ label, trigger, children, enabled = true }: {
  label: string; trigger: ReactNode; children: ReactNode; enabled?: boolean;
}) {
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const visible = open && enabled;

  useEffect(() => { if (!enabled) setOpen(false); }, [enabled]);
  useEffect(() => {
    if (!visible) return;
    panel.current?.querySelector<HTMLElement>("input:enabled, button:enabled, select:enabled, a[href]")?.focus();
    function dismiss(event: PointerEvent) {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false);
    }
    document.addEventListener("pointerdown", dismiss);
    return () => document.removeEventListener("pointerdown", dismiss);
  }, [visible]);

  return <div className="workspace-popover" ref={root} onKeyDown={(event) => {
    if (!visible || event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    setOpen(false);
    button.current?.focus();
  }} onBlur={(event) => {
    if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
  }}>
    <button ref={button} type="button" className="secondary compact workspace-popover-trigger"
      aria-label={label} title={label} aria-expanded={visible} aria-controls={id}
      onClick={() => setOpen((current) => !current)}>
      {trigger}
    </button>
    <div id={id} ref={panel} hidden={!visible} className="workspace-popover-panel" role="group" aria-label={label}>{children}</div>
  </div>;
}
