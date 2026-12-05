"use client";

import type { AccountProfile } from "@/lib/account-profile";
import { AccountAvatar } from "./account-profile";

import Link from "next/link";
import { BookOpen, CalendarClock, ChevronRight, HardDrive, Landmark, LibraryBig, LogOut, Menu, PanelLeft, RefreshCw, Search, X } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { BRAND } from "@/lib/branding";
import { fmt } from "@/lib/i18n";
import { MEDIA_VIEWS, SECTIONS, TREASURY_VIEWS, type Section } from "@/lib/workspace-navigation";
import { Brand, ModuleIcon, type ModuleSymbol } from "./brand";
import { useI18n } from "./i18n-provider";

const symbols: Record<Section, ModuleSymbol> = { chat: "gate", media: "cinema", music: "muse", activity: "archive", treasury: "treasury", settings: "throne" };

function BeastStatus({ hint }: { hint: string }) {
  const [open, setOpen] = useState(false);
  const popoverId = useId();
  const control = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    function dismissOutside(event: PointerEvent) {
      if (event.target instanceof Node && !control.current?.contains(event.target)) setOpen(false);
    }
    function dismissOnEscape(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.defaultPrevented || document.querySelector("dialog[open], [aria-modal='true']")) return;
      event.preventDefault();
      setOpen(false);
      trigger.current?.focus({ preventScroll: true });
    }
    document.addEventListener("pointerdown", dismissOutside);
    document.addEventListener("keydown", dismissOnEscape);
    return () => {
      document.removeEventListener("pointerdown", dismissOutside);
      document.removeEventListener("keydown", dismissOnEscape);
    };
  }, [open]);

  return <>
    <span className="server-awake server-status-desktop" lang="en" title={hint}>{BRAND.serverAwake}</span>
    <div ref={control} className="server-status-mobile">
      <button ref={trigger} type="button" className="icon-button server-status-trigger" aria-expanded={open}
        aria-controls={popoverId} aria-describedby={open ? popoverId : undefined} onClick={() => setOpen(!open)}>
        <span className="server-awake" aria-hidden />
        <span className="sr-only" lang="en">{BRAND.serverAwake}</span>
      </button>
      <p id={popoverId} className="server-status-popover" hidden={!open}>{hint}</p>
    </div>
  </>;
}

type Props = {
  section: Section;
  subSection?: string;
  sections: Section[];
  email?: string;
  accountProfile: AccountProfile;
  signOut: () => void;
  serverAwake: boolean;
  canAdmin: boolean;
  disk?: { free?: number; total?: number; busy: boolean; updated?: string | null; refresh: () => void };
  mediaViews: (keyof typeof MEDIA_VIEWS)[];
  mediaView: keyof typeof MEDIA_VIEWS;
  treasuryViews?: (keyof typeof TREASURY_VIEWS)[];
  treasuryView?: keyof typeof TREASURY_VIEWS;
  history?: (closeDrawer: () => void) => ReactNode;
  headerAction?: ReactNode;
  flow?: boolean;
  children: ReactNode;
};

export default function WorkspaceShell({ section, subSection, sections, email, accountProfile, signOut, disk, serverAwake, canAdmin, mediaViews, mediaView, treasuryViews = [], treasuryView = "vault", history, headerAction, flow, children }: Props) {
  const { intlLocale, t } = useI18n();
  const [collapsed, setCollapsed] = useState(false);
  const drawer = useRef<HTMLDialogElement>(null);
  const drawerClose = useRef<HTMLButtonElement>(null);
  const workspace = useRef<HTMLDivElement>(null);

  const closeDrawer = useCallback(() => {
    const dialog = drawer.current;
    if (!dialog?.open || dialog.hasAttribute("data-closing")) return;
    // Keep the dialog modal until its CSS transition finishes, including on iOS.
    dialog.setAttribute("data-closing", "");
    const transitions = dialog.getAnimations().map((animation) => animation.finished);
    void Promise.allSettled(transitions).then(() => {
      dialog.removeAttribute("data-closing");
      if (dialog.open) dialog.close();
    });
  }, []);

  useEffect(() => { closeDrawer(); }, [closeDrawer, section]);
  useEffect(() => {
    const desktop = window.matchMedia("(min-width: 761px)");
    function closeOnDesktop() { if (desktop.matches) drawer.current?.close(); }
    desktop.addEventListener("change", closeOnDesktop);
    return () => desktop.removeEventListener("change", closeOnDesktop);
  }, []);

  useEffect(() => {
    const viewport = window.visualViewport;
    const host = workspace.current;
    if (!viewport || !host || !flow) return;
    // On iOS the keyboard can shrink only the visual viewport, leaving 100dvh unchanged.
    function fitKeyboard() {
      if (viewport && viewport.scale === 1 && document.activeElement?.matches(".flow-dock input:not([type=checkbox])")) {
        host?.style.setProperty("--workspace-height", `${viewport.height + viewport.offsetTop}px`);
      } else host?.style.removeProperty("--workspace-height");
    }
    viewport.addEventListener("resize", fitKeyboard);
    viewport.addEventListener("scroll", fitKeyboard);
    document.addEventListener("focusin", fitKeyboard);
    document.addEventListener("focusout", fitKeyboard);
    fitKeyboard();
    return () => {
      viewport.removeEventListener("resize", fitKeyboard);
      viewport.removeEventListener("scroll", fitKeyboard);
      document.removeEventListener("focusin", fitKeyboard);
      document.removeEventListener("focusout", fitKeyboard);
      host.style.removeProperty("--workspace-height");
    };
  }, [flow, section]);

  function lore(name: Section) {
    return name === "settings" && !canAdmin ? BRAND.navigation.accountSettings : BRAND.navigation[name];
  }

  const navigation = (mobile: boolean) => <>
    <div className="sidebar-brand">
      <Link href="/" aria-label={BRAND.name} onClick={closeDrawer}><Brand /></Link>
      {mobile && <button ref={drawerClose} className="icon-button" aria-label={t.nav.closeMenu} onClick={closeDrawer}><X size={18} /></button>}
    </div>
    <div className="sidebar-scroll">
      <nav aria-label={t.nav.appsLabel} className="primary-nav">
        {sections.map((name) => {
          const { path } = SECTIONS[name];
          const label = t.nav.sections[name];
          const loreName = lore(name);
          const symbol = name === "settings" && !canAdmin ? "covenant" : symbols[name];
          const garden = name === "media" || (name === "music" && !sections.includes("media"));
          const sanctum = canAdmin && name === "treasury";
          const nestedMedia = name === "media" && mediaViews.length > 1 && (mobile || !collapsed);
          const nestedTreasury = canAdmin && name === "treasury" && treasuryViews.length > 1 && (mobile || !collapsed);
          const nested = nestedMedia || nestedTreasury;
          const href = name === "media" && mediaViews.length
            ? MEDIA_VIEWS[mediaViews[0]].path
            : name === "treasury" && treasuryViews.length
              ? TREASURY_VIEWS[treasuryViews[0]].path
              : path;
          return <div key={name}>
            {garden && <p className="nav-label" lang="en">{BRAND.garden}</p>}
            {sanctum && <p className="nav-label" lang="en">{BRAND.innerSanctum}</p>}
            <Link className="nav-module" href={href} title={`${loreName} · ${label}`}
              data-active={section === name || undefined} aria-current={section === name && !nested ? "page" : undefined} onClick={closeDrawer}>
              <ModuleIcon symbol={symbol} className="nav-module-symbol" /><span className="nav-module-copy"><strong lang="en">{loreName}</strong><small>{name === "media" ? t.nav.mediaSubtitle : name === "treasury" ? t.nav.treasurySubtitle : label}</small></span>
            </Link>
            {nestedMedia && <div className="media-subnav" role="group" aria-label={t.nav.mediaViewsLabel}>
              {mediaViews.map((view) => {
                const SubIcon = view === "explore" ? Search : LibraryBig;
                return <Link key={view} href={MEDIA_VIEWS[view].path} aria-current={section === "media" && mediaView === view ? "page" : undefined} onClick={closeDrawer}>
                  <SubIcon size={15} aria-hidden /><span>{t.nav.mediaViews[view]}</span>
                </Link>;
              })}
            </div>}
            {nestedTreasury && <div className="media-subnav" role="group" aria-label={t.nav.treasuryViewsLabel}>
              {treasuryViews.map((view) => {
                const SubIcon = view === "vault" ? Landmark : view === "ledger" ? BookOpen : CalendarClock;
                return <Link key={view} href={TREASURY_VIEWS[view].path} aria-current={section === "treasury" && treasuryView === view ? "page" : undefined} onClick={closeDrawer}>
                  <SubIcon size={15} aria-hidden /><span>{t.nav.treasuryViews[view]}</span>
                </Link>;
              })}
            </div>}
          </div>;
        })}
      </nav>
      {history?.(closeDrawer)}
    </div>
    <div className="sidebar-footer">
      {disk && <section className="storage" aria-label={t.nav.serverSpaceLabel}>
        <div className="storage-heading"><HardDrive size={15} aria-hidden /><span lang="en">{BRAND.server}</span><button className="icon-button" title={t.nav.checkDiskSpace} aria-label={t.nav.checkDiskSpace} disabled={disk.busy} onClick={disk.refresh}><RefreshCw size={14} className={disk.busy ? "spinning" : undefined} /></button></div>
        {disk.free !== undefined && disk.total !== undefined ? <>
          <progress max={disk.total} value={Math.min(disk.total, Math.max(0, disk.total - disk.free))} aria-label={t.nav.usedSpaceLabel} />
          <small className={disk.free < 10 ? "low-space" : "muted"} title={disk.updated ? new Date(disk.updated).toLocaleString(intlLocale) : undefined}>{fmt(t.nav.freeSpaceOf, { free: disk.free, total: disk.total })}</small>
        </> : <small className="muted">{disk.busy ? t.nav.checkingSpace : t.nav.spaceNotChecked}</small>}
      </section>}
      <div className="profile">
        <AccountAvatar email={email} name={accountProfile.displayName} src={accountProfile.avatarSrc} />
        <div className="profile-info"><strong>{accountProfile.displayName ?? t.nav.myAccount}</strong><span title={email}>{email ?? "Google"}</span></div>
        <button className="icon-button" title={t.nav.signOut} aria-label={t.nav.signOut} onClick={signOut}><LogOut size={16} /></button>
      </div>
    </div>
  </>;

  return <div ref={workspace} className={collapsed ? "workspace sidebar-collapsed" : "workspace"}>
    <a className="skip-link" href="#main-content">{t.nav.skipToContent}</a>
    <aside className="sidebar">{navigation(false)}</aside>
    <dialog ref={drawer} className="nav-drawer" aria-label={fmt(t.nav.menuOf, { brand: BRAND.name })}
      onCancel={(event) => { event.preventDefault(); closeDrawer(); }}
      onClick={(event) => { if (event.target === event.currentTarget) closeDrawer(); }}>
      <aside>{navigation(true)}</aside>
    </dialog>
    <div className="workspace-body">
      <header className="workspace-bar">
        <button className="icon-button desktop-toggle" title={collapsed ? t.nav.expandSidebar : t.nav.collapseSidebar} aria-label={collapsed ? t.nav.expandSidebar : t.nav.collapseSidebar} aria-pressed={collapsed} onClick={() => setCollapsed(!collapsed)}><PanelLeft size={18} /></button>
        <button className="icon-button mobile-toggle" aria-label={t.nav.openMenu} onClick={() => {
          drawer.current?.showModal();
          drawerClose.current?.focus({ preventScroll: true });
        }}><Menu size={20} /></button>
        <span className="breadcrumb-root">{BRAND.name}</span><ChevronRight size={13} aria-hidden />
        <span className={subSection ? "workspace-section-name breadcrumb-parent" : "workspace-section-name"} lang="en" title={t.nav.sections[section]}>{lore(section)}</span>
        {subSection && <>
          <ChevronRight size={13} aria-hidden />
          <span className="workspace-section-name workspace-subsection-name">{subSection}</span>
        </>}
        <div className="workspace-bar-end">
          {serverAwake && <BeastStatus key={`${section}/${subSection ?? ""}`} hint={t.nav.serverAwakeHint} />}
          {headerAction}
        </div>
      </header>
      <main id="main-content" tabIndex={-1} className={flow ? "workspace-content workspace-content-flow" : "workspace-content"}>{children}</main>
    </div>
  </div>;
}
