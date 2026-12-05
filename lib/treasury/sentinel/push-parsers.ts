import { plainAlertText } from "../../../workers/treasury-email-sentinel/src/alert-text.ts";
import {
  bogotaDate,
  parseSentinelEmail,
  sentinelInstitution,
  sentinelInstitutionProfile,
  type ParsedAlert,
} from "./email-parsers.ts";

export { sentinelInstitution };

export interface SentinelPush {
  app_name: string;
  title: string;
  body: string;
  occurred_at: string;
}

export function parseSentinelPush(push: SentinelPush): ParsedAlert {
  const title = plainAlertText(push.title);
  const body = plainAlertText(push.body);
  // Check app_name/sender first (preserving app precedence), upgrading bare Rappi -> RappiCard if mentioned in text,
  // and fall back to title/body for SMS short codes.
  const appBank = sentinelInstitution(push.app_name);
  const textBank =
    sentinelInstitutionProfile(title, false)?.institution ??
    sentinelInstitutionProfile(body, true)?.institution ??
    null;
  const bank = appBank === "RappiPay" && textBank === "RappiCard"
    ? "RappiCard"
    : (appBank ?? textBank);
  const appText = bank ?? push.app_name;
  const subject = title || appText;

  // Colombian domestic alerts default to COP. Global66 must identify the transaction currency.
  const alert = parseSentinelEmail(
    { sender: appText, subject, body, date: push.occurred_at },
    bank && bank !== "Global66" ? "COP" : undefined,
  );

  const merchant = alert.merchant_or_desc !== subject ? alert.merchant_or_desc : null;
  const occurred_at = alert.occurred_at ?? push.occurred_at;
  const booking_date = alert.booking_date ?? bogotaDate.format(new Date(push.occurred_at));

  return {
    ...alert,
    institution_hint: bank ?? null,
    occurred_at,
    booking_date,
    merchant_or_desc: merchant || null,
    parse_status: bank && alert.amount_minor && alert.currency && alert.direction !== "unknown" ? "parsed" : "needs_review",
  };
}
