"use client";

import Link from "next/link";
import { BRAND } from "@/lib/branding";
import type { Locale } from "@/lib/i18n";
import { VERSION_STAMP } from "@/lib/version";
import { SETTINGS_TABS, allowedSettingsTabs, settingsTabForPath, type Section } from "@/lib/workspace-navigation";
import AdminPanel from "./admin-panel";
import { BrandMark } from "./brand";
import CinemaSettings from "./cinema-settings";
import { useI18n } from "./i18n-provider";
import MuseSettings from "./muse-settings";
import TelegramSettingsCard from "./telegram-settings";
import { PageHeading } from "./workspace-ui";
import { AccountProfileEditor, type useAccountProfile } from "./account-profile";

// The startup and language preferences stay in the browser; Telegram links to the Supabase account.
export default function SettingsPanel({ email, userId, accountProfile, options, startup, onStartup, canCinema, canMusic, isAdmin, pathname }: {
  email?: string;
  userId: string;
  accountProfile: ReturnType<typeof useAccountProfile>;
  options: Section[];
  startup: Section | "auto";
  onStartup: (page: Section | "auto") => void;
  canCinema: boolean;
  canMusic: boolean;
  isAdmin: boolean;
  pathname: string;
}) {
  const { locale, setLocale, t } = useI18n();
  const tabs = allowedSettingsTabs({ canCinema, canMusic, isAdmin });
  const current = settingsTabForPath(pathname, { canCinema, canMusic, isAdmin });

  const tabLabel = (tab: (typeof SETTINGS_TABS)[keyof typeof SETTINGS_TABS]) => {
    if (tab === SETTINGS_TABS.general) return t.nav.settingsTabs.general;
    if (tab === SETTINGS_TABS.telegram) return t.nav.settingsTabs.telegram;
    if (tab === SETTINGS_TABS.cinema) return t.nav.settingsTabs.cinema;
    if (tab === SETTINGS_TABS.muse) return t.nav.settingsTabs.muse;
    return t.nav.settingsTabs.admin;
  };

  return <section className="workspace-page" aria-labelledby="settings-title">
    <PageHeading id="settings-title" title={t.settings.title} />
    {tabs.length > 1 && <nav className="workspace-tabs mobile-scroll-rail" aria-label={t.settings.tabsLabel}>
      {tabs.map((tab) => <Link key={tab.path} href={tab.path} aria-current={current === tab ? "page" : undefined}>{tabLabel(tab)}</Link>)}
    </nav>}
    <div className="workspace-view" key={current.path}>
      {current === SETTINGS_TABS.general && <>
        <AccountProfileEditor key={userId + String(accountProfile.ready)} userId={userId} email={email} {...accountProfile} />
        <div className="card settings-card">
          <div><label htmlFor="startup-page">{t.settings.startupLabel}</label><p className="muted" id="startup-hint">{t.settings.startupHint}</p></div>
          <select id="startup-page" aria-describedby="startup-hint" value={startup === "auto" || options.includes(startup) ? startup : "auto"} onChange={(event) => onStartup(event.target.value as Section | "auto")}>
            <option value="auto">{t.settings.startupAuto}</option>
            {options.map((option) => <option key={option} value={option}>{t.nav.sections[option]}</option>)}
          </select>
        </div>
        <div className="card settings-card">
          <div><label htmlFor="ui-language">{t.settings.languageLabel}</label><p className="muted" id="language-hint">{t.settings.languageHint}</p></div>
          <select id="ui-language" aria-describedby="language-hint" value={locale} onChange={(event) => setLocale(event.target.value as Locale)}>
            <option value="es">{t.settings.languageEs}</option>
            <option value="en">{t.settings.languageEn}</option>
          </select>
        </div>
        <div className="card about-brand">
          <BrandMark />
          <div>
            <h2 className="brand-wordmark">{BRAND.name}</h2>
            <p className="muted" lang="en">{BRAND.expandedName}</p>
            <p className="about-slogan" lang="en">{BRAND.slogan}</p>
            <p className="hardware-stamp" lang="en">
              <strong>{BRAND.hardwareLabel}</strong>
              <span>{BRAND.hardwareSerial}</span>
              <span className="version-stamp" aria-label={t.settings.versionLabel}>{VERSION_STAMP}</span>
            </p>
          </div>
        </div>
      </>}
      {current === SETTINGS_TABS.telegram && canMusic && <TelegramSettingsCard />}
      {current === SETTINGS_TABS.cinema && canCinema && <CinemaSettings />}
      {current === SETTINGS_TABS.muse && canMusic && <MuseSettings />}
      {current === SETTINGS_TABS.admin && isAdmin && <AdminPanel />}
    </div>
  </section>;
}
