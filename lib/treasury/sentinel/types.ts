import type { ParsedAlert } from "./email-parsers.ts";

export interface SentinelInboxItem extends ParsedAlert {
  id: string;
  source_channel: "email_worker" | "ios_sentinel";
  received_at: string;
  source_kind?: "ios_wallet" | "ios_push" | "ios_sms" | null;
  wallet_card_name?: string | null;
  account_product_hint?: string | null;
  status?: "pending" | "duplicate_review" | "promoted" | "dismissed";
}

export const duplicateResolutions = ["merge_enrich", "discard_duplicate", "keep_distinct"] as const;
export type DuplicateResolution = (typeof duplicateResolutions)[number];

export function isDuplicateResolution(action: unknown): action is DuplicateResolution {
  return duplicateResolutions.some((value) => value === action);
}

export interface SentinelDuplicate {
  incoming: SentinelInboxItem;
  candidate: SentinelInboxItem;
  match: { time_delta_seconds: number; merchant_similarity: number };
}

export interface SentinelInbox {
  pending_count: number;
  pending: SentinelInboxItem[];
  duplicates?: SentinelDuplicate[];
  recent: (Pick<SentinelInboxItem, "id" | "source_channel" | "institution_hint" | "booking_date" |
    "parse_status" | "merchant_or_desc" | "amount_minor" | "currency"> & {
    status: "promoted" | "dismissed";
    reviewed_at: string;
  })[];
}

export interface SentinelDevice {
  id: string;
  label: string;
  token_prefix: string;
  ingested_count: number;
  last_seen_at: string | null;
}

export interface SentinelCoverage {
  last_alert: string | null;
  last_email: string | null;
  last_device_seen: string | null;
  registered_devices: number;
  connected_devices: number;
}
