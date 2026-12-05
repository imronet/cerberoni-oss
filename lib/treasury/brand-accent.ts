const BRAND_ACCENTS = [
  { names: ["bancolombia"], color: "#FDDA24" },
  { names: ["banco de bogota", "bancodebogota"], color: "#3B82F6" },
  { names: ["nequi"], color: "#E11D8F" },
  { names: ["nu", "nubank"], color: "#9333EA" },
  { names: ["rappi", "rappipay", "rappicard"], color: "#FF441F" },
  { names: ["daviplata", "davivienda"], color: "#EF4444" },
  { names: ["lulo", "lulobank"], color: "#A3E635" },
  { names: ["falabella"], color: "#84CC16" },
  { names: ["global66", "global 66"], color: "#14B8A6" },
  { names: ["uala"], color: "#FB7185" },
  { names: ["dale"], color: "#F97316" },
] as const;

function accentFor(value: string): string | undefined {
  const normalized = value.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const words = ` ${normalized} `;
  return BRAND_ACCENTS.find(({ names }) => names.some((name) => words.includes(` ${name} `)))?.color;
}

export function resolveBankBrandAccent(institution: string, name: string): string {
  return accentFor(institution) ?? accentFor(name) ?? "#EDE9DD";
}
