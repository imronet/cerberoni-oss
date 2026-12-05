import type { Metadata, Viewport } from "next";
import { GeistSans } from "geist/font/sans";
import { GeistMono } from "geist/font/mono";
import { BRAND } from "@/lib/branding";
import { I18nProvider } from "./i18n-provider";
import "./globals.css";

export const metadata: Metadata = {
  title: BRAND.name,
  description: BRAND.expandedName,
  robots: { index: false, follow: false },
};

export const viewport: Viewport = { themeColor: "#000000", viewportFit: "cover", colorScheme: "dark" };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="es" className={`${GeistSans.variable} ${GeistMono.variable}`}>
      <body><I18nProvider>{children}</I18nProvider></body>
    </html>
  );
}
