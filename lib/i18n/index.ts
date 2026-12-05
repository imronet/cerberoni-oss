import { EN_MESSAGES } from "./en";
import { ES_MESSAGES, type Messages } from "./es";

export type Locale = "es" | "en";
export type { Messages };

export const DEFAULT_LOCALE: Locale = "es";
export const LOCALE_STORAGE_KEY = "cerberoni:locale";

export const DICTIONARIES: Record<Locale, Messages> = {
  es: ES_MESSAGES,
  en: EN_MESSAGES,
};

export function normalizeLocale(value: unknown): Locale {
  if (typeof value !== "string") return DEFAULT_LOCALE;
  const clean = value.trim().toLowerCase();
  return clean === "en" || clean.startsWith("en-") ? "en" : "es";
}

export function intlLocaleFor(locale: Locale): string {
  return locale === "en" ? "en-US" : "es-CO";
}

export function fmt(template: string, vars: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (_match, key: string) => (key in vars ? String(vars[key]) : `{${key}}`));
}
