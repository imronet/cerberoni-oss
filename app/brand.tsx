import { BRAND } from "@/lib/branding";

export type ModuleSymbol = "gate" | "cinema" | "library" | "muse" | "archive" | "treasury" | "throne" | "covenant";

export function ModuleIcon({ symbol, size = 24, className }: { symbol: ModuleSymbol; size?: number; className?: string }) {
  return <svg width={size} height={size} className={className} aria-hidden="true">
    <use href={`/cerberoni-symbols.svg#${symbol}`} />
  </svg>;
}

export function BrandMark() {
  return <span className="cerberoni-mark" aria-hidden="true" />;
}

export function Brand() {
  return <span className="brand"><BrandMark /><span className="brand-wordmark">{BRAND.name}</span></span>;
}
