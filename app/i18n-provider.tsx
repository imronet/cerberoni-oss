"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { DEFAULT_LOCALE, DICTIONARIES, LOCALE_STORAGE_KEY, intlLocaleFor, normalizeLocale, type Locale, type Messages } from "@/lib/i18n";

type I18nContextValue = {
  locale: Locale;
  intlLocale: string;
  t: Messages;
  setLocale: (next: Locale) => void;
};

const I18nContext = createContext<I18nContextValue>({
  locale: DEFAULT_LOCALE,
  intlLocale: intlLocaleFor(DEFAULT_LOCALE),
  t: DICTIONARIES[DEFAULT_LOCALE],
  setLocale: () => undefined,
});

export function I18nProvider({ children }: { children: ReactNode }) {
  const [locale, setLocaleState] = useState<Locale>(DEFAULT_LOCALE);

  useEffect(() => {
    try {
      const saved = localStorage.getItem(LOCALE_STORAGE_KEY);
      if (saved) {
        const next = normalizeLocale(saved);
        setLocaleState(next);
        document.documentElement.lang = next;
        return;
      }
    } catch { /* Browser storage is optional. */ }
    document.documentElement.lang = DEFAULT_LOCALE;
  }, []);

  const setLocale = useCallback((next: Locale) => {
    setLocaleState(next);
    document.documentElement.lang = next;
    try { localStorage.setItem(LOCALE_STORAGE_KEY, next); } catch { /* Session-only fallback. */ }
  }, []);

  const value = useMemo<I18nContextValue>(() => ({
    locale,
    intlLocale: intlLocaleFor(locale),
    t: DICTIONARIES[locale],
    setLocale,
  }), [locale, setLocale]);

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n() {
  return useContext(I18nContext);
}
