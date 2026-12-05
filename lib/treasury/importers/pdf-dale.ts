import { normalizeStatementText } from "./parse-utils.ts";
import { groupPdfItemsByLine, readPdfBalance, readPdfColumnBalance, readPdfPeriod } from "./pdf-reader.ts";
import type { TreasurySourceAdapter } from "./types.ts";

export const dalePdfAdapter: TreasurySourceAdapter = {
  id: "dale-pdf",
  label: "dale! (PDF)",
  formats: ["pdf"],

  detect(input) {
    if (input.format !== "pdf") return false;
    const text = groupPdfItemsByLine(input.pdfItems ?? []).map((line) => line.text).join(" ");
    return /extracto (?:de )?deposito electronico(?=.*saldo inicial)(?=.*saldo final)/.test(normalizeStatementText(text));
  },

  parse(input) {
    const items = input.pdfItems ?? [];
    const lines = groupPdfItemsByLine(items);
    const text = normalizeStatementText(lines.map((line) => line.text).join(" "));
    const period = readPdfPeriod(text);
    const leftColumn = groupPdfItemsByLine(items.filter((item) => item.x < 200));
    const hasTwoColumnSummary = /\btotal (?:abonos|debitos)\b/.test(text);
    const readBalance = (label: RegExp) => readPdfColumnBalance(leftColumn, label) ??
      readPdfBalance(leftColumn, label) ?? (hasTwoColumnSummary ? null : readPdfBalance(lines, label));
    return {
      adapterId: this.id,
      adapterLabel: this.label,
      sourceFormat: "pdf",
      periodStart: period?.start ?? null,
      periodEnd: period?.end ?? null,
      openingBalanceMinor: readBalance(/\bsaldo (?:inicial|anterior)\b/),
      closingBalanceMinor: readBalance(/\bsaldo (?:final|actual)\b/),
      rows: [],
      warnings: [],
      noActivityReported: /\bno tienes movimientos en este mes\b/.test(text),
    };
  },
};
