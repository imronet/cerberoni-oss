"use client";

import { ExternalLink, Send } from "lucide-react";
import { useEffect, useState } from "react";
import { fmt } from "@/lib/i18n";
import { getSupabase } from "@/lib/supabase";
import { useI18n } from "./i18n-provider";

type TelegramSettings = { username: string; linked: boolean };
const USERNAME = /^[A-Za-z][A-Za-z0-9_]{4,31}$/;

export default function TelegramSettingsCard() {
  const { t } = useI18n();
  const [settings, setSettings] = useState<TelegramSettings | null>();
  const [link, setLink] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    async function readSettings() {
      const { data, error } = await getSupabase().rpc("telegram_settings");
      if (!active) return;
      if (error?.code === "PGRST202") setSettings(null);
      else if (error) setError(t.telegram.settings.readError);
      else setSettings(data && USERNAME.test(data.username) ? { username: data.username, linked: data.linked === true } : null);
    }
    void readSettings().catch(() => { if (active) setError(t.telegram.settings.readErrorShort); });
    // Telegram confirms the link asynchronously after the user presses Start.
    const timer = link && !settings?.linked ? window.setInterval(() => {
      if (document.visibilityState === "visible") void readSettings().catch(() => undefined);
    }, 3000) : undefined;
    return () => { active = false; window.clearInterval(timer); };
  }, [link, settings?.linked, t.telegram.settings.readError, t.telegram.settings.readErrorShort]);

  // Keep the one-time link in memory until the account is linked.
  async function startLink() {
    setPending(true);
    setError("");
    try {
      const { data, error } = await getSupabase().rpc("start_telegram_link");
      if (error || !data || !USERNAME.test(data.username) || !/^[a-f0-9]{32}$/.test(data.code)) throw new Error();
      setLink(`https://t.me/${data.username}?start=${data.code}`);
    } catch { setError(t.telegram.settings.createLinkError); }
    finally { setPending(false); }
  }

  async function unlink() {
    setPending(true);
    setError("");
    try {
      const { error } = await getSupabase().rpc("unlink_telegram");
      if (error) throw error;
      setLink("");
      setSettings((current) => current ? { ...current, linked: false } : current);
    } catch { setError(t.telegram.settings.unlinkError); }
    finally { setPending(false); }
  }

  return <div className="card settings-card telegram-settings">
    <div>
      <h2>Telegram</h2>
      <p className="muted">{settings?.linked ? fmt(t.telegram.settings.linkedTo, { username: settings.username }) : settings ? t.telegram.settings.receivePrivate : settings === null ? t.telegram.settings.unavailable : t.telegram.settings.checking}</p>
      {link && !settings?.linked && <p className="muted">{t.telegram.settings.openBotHint}</p>}
      {error && <p className="error" role="alert">{error}</p>}
    </div>
    {settings && <div className="telegram-actions">
      {settings.linked ? <button type="button" className="secondary" disabled={pending} onClick={() => void unlink()}>{t.common.unlink}</button> : <>
        {link && <a className="text-link" href={link} target="_blank" rel="noreferrer">{t.telegram.settings.openTelegram} <ExternalLink size={15} aria-hidden /></a>}
        <button type="button" className="secondary" disabled={pending} onClick={() => void startLink()}><Send size={16} aria-hidden /> {link ? t.telegram.settings.newLink : t.telegram.settings.linkTelegram}</button>
      </>}
    </div>}
  </div>;
}
