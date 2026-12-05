"use client";

import Link from "next/link";
import { Send } from "lucide-react";
import { useState } from "react";
import { fmt } from "@/lib/i18n";
import type { MusicJob, TelegramDelivery as Delivery } from "@/lib/music";
import { getSupabase } from "@/lib/supabase";
import { useI18n } from "./i18n-provider";

export default function TelegramDelivery({ job }: { job: MusicJob }) {
  const { t } = useI18n();
  const [sending, setSending] = useState(false);
  const [lastStatus, setLastStatus] = useState<Delivery>();
  const [error, setError] = useState("");
  const [needsLink, setNeedsLink] = useState(false);
  if (job.status === "done" && job.result?.delivery_error === true) {
    return <p className="error">{t.telegram.deliveryErrorSaved}</p>;
  }
  if (job.status !== "done" || job.result?.delivery_ready !== true) return null;
  const delivery = job.result.telegram_delivery;
  const status = delivery?.status;
  // Keep the pending label while the job still has the last polled result.
  const justQueued = lastStatus !== undefined && lastStatus === delivery;

  // The backend chooses the recipient from the account's stored Telegram link.
  async function send() {
    setSending(true);
    setError("");
    setNeedsLink(false);
    try {
      const { error } = await getSupabase().rpc("request_telegram_delivery", { p_job_id: job.id });
      if (error?.code === "PT412") setNeedsLink(true);
      else if (error?.code === "PT409") setError(t.telegram.otherChatError);
      else if (error?.code === "PT429") setError(t.telegram.busyError);
      else if (error) setError(t.telegram.startError);
      else setLastStatus(delivery ?? { status: "pending", sent: 0, total: 0 });
    } catch { setError(t.telegram.startError); }
    finally { setSending(false); }
  }

  if ((!delivery && lastStatus) || justQueued || status === "pending" || status === "sending") {
    const count = delivery?.total ? fmt(t.telegram.countOf, { sent: delivery.sent, total: delivery.total }) : "";
    return <p className="muted" role="status">{status === "sending" ? t.telegram.sendingStatus : t.telegram.queuedStatus}{count}</p>;
  }
  if (status === "sent") return <p className="muted" role="status">{t.telegram.sentCleaning}</p>;
  if (status === "delivered") return <p className="muted" role="status">{t.telegram.deliveredCleaned}</p>;

  return <div className="telegram-delivery">
    <p>{status === "failed" ? (delivery?.error && t.telegram.errors[delivery.error]) || t.telegram.pendingFallback : t.telegram.readyPrompt}</p>
    <button type="button" className="secondary" onClick={() => void send()} disabled={sending}>
      <Send size={16} aria-hidden /> {sending ? t.telegram.sending : status === "failed" ? t.telegram.retryTelegram : "Telegram"}
    </button>
    {needsLink && <p className="muted">{t.telegram.linkFirstPrefix}<Link className="text-link" href="/ajustes">{t.telegram.linkFirstAnchor}</Link>.</p>}
    {error && <p className="error" role="alert">{error}</p>}
  </div>;
}
