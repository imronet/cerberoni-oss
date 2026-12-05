import { bancolombiaXlsAdapter } from "./bancolombia-xls.ts";
import { genericCsvAdapter, genericSpreadsheetAdapter } from "./generic-csv.ts";
import { detectStatementCurrency } from "./parse-utils.ts";
import { bancolombiaPdfAdapter } from "./pdf-bancolombia.ts";
import { bogotaCardPdfAdapter } from "./pdf-bogota-card.ts";
import { bogotaLoanPdfAdapter } from "./pdf-bogota-loan.ts";
import { bogotaSavingsPdfAdapter } from "./pdf-bogota.ts";
import { dalePdfAdapter } from "./pdf-dale.ts";
import { parseGenericPdf } from "./pdf-generic.ts";
import { global66PdfAdapter } from "./pdf-global66.ts";
import { guamaCardPdfAdapter } from "./pdf-guama-card.ts";
import { luloPdfAdapter } from "./pdf-lulo.ts";
import { nequiPdfAdapter } from "./pdf-nequi.ts";
import { nuPdfAdapter } from "./pdf-nu.ts";
import { rappiCardPdfAdapter } from "./pdf-rappi-card.ts";
import { rappiCuentaPdfAdapter } from "./pdf-rappicuenta.ts";
import { groupPdfItemsByLine } from "./pdf-reader.ts";
import { hasXlsxZipSignature, readXlsxRows } from "./xlsx-reader.ts";
import type { ParsedStatement, StatementInput, TreasurySourceAdapter } from "./types.ts";

export const STATEMENT_ADAPTERS: readonly TreasurySourceAdapter[] = [
  bancolombiaXlsAdapter,
  bancolombiaPdfAdapter,
  rappiCardPdfAdapter,
  bogotaCardPdfAdapter,
  bogotaLoanPdfAdapter,
  guamaCardPdfAdapter,
  bogotaSavingsPdfAdapter,
  rappiCuentaPdfAdapter,
  global66PdfAdapter,
  dalePdfAdapter,
  nequiPdfAdapter,
  nuPdfAdapter,
  luloPdfAdapter,
  genericSpreadsheetAdapter,
  genericCsvAdapter,
];

export function detectStatementAdapter(input: StatementInput): TreasurySourceAdapter | null {
  for (const adapter of STATEMENT_ADAPTERS) {
    if (adapter.formats.includes(input.format) && adapter.detect(input)) {
      return adapter;
    }
  }
  return null;
}

export function parseStatementWithRegistry(
  input: StatementInput,
  preferredAdapterId?: string,
): ParsedStatement {
  const adapter = preferredAdapterId
    ? STATEMENT_ADAPTERS.find((a) => a.id === preferredAdapterId)
    : detectStatementAdapter(input);

  const specialized = adapter?.parse(input);
  let statement = specialized;
  if (input.format === "pdf" && (!specialized || (!specialized.rows.length && !specialized.noActivityReported && !specialized.expectedAccountType))) {
    const fallbackInput = adapter?.filterFallbackPdfItems && input.pdfItems
      ? { ...input, pdfItems: adapter.filterFallbackPdfItems(input.pdfItems) }
      : input;
    statement = parseGenericPdf(fallbackInput, specialized) ?? specialized;
  }
  const currency = statement?.currency ?? specialized?.currency ?? detectStatementCurrency(
    input.pdfItems ? groupPdfItemsByLine(input.pdfItems).map((line) => line.text).join("\n")
      : input.spreadsheetRows?.map((row) => row.join("\t")).join("\n") ?? input.text ?? "",
  );
  if (statement) return currency === undefined ? statement : { ...statement, currency };

  return {
    adapterId: "unknown",
    adapterLabel: "Desconocido",
    sourceFormat: input.format,
    currency,
    periodStart: null,
    periodEnd: null,
    openingBalanceMinor: null,
    closingBalanceMinor: null,
    rows: [],
    warnings: ["No deterministic adapter matched this statement format."],
  };
}

export async function parseStatementFile(
  file: Pick<StatementInput, "filename" | "currency"> & { format: "xls" | "csv"; buffer: ArrayBuffer },
): Promise<{ input: StatementInput; statement: ParsedStatement }> {
  const { buffer, ...metadata } = file;
  const isWorkbook = metadata.format === "xls" &&
    (hasXlsxZipSignature(buffer) || /\.xlsx$/i.test(metadata.filename));
  const input: StatementInput = isWorkbook
    ? { ...metadata, spreadsheetRows: await readXlsxRows(buffer) }
    : { ...metadata, text: new TextDecoder("utf-8").decode(buffer) };
  return { input, statement: parseStatementWithRegistry(input) };
}

export * from "./types.ts";
export { inspectCsvPreview, inspectTabularPreview, type CsvPreviewInfo } from "./generic-csv.ts";
export { applyPdfColumnMapping } from "./pdf-generic.ts";
export { parseCsvMatrix } from "./csv-reader.ts";
export { groupPdfItemsByLine, joinPdfTextItems, pdfItemSeparator } from "./pdf-reader.ts";
export {
  classifyStatementRow,
  isStatementInterestCredit,
  normalizeStatementText,
  parseStatementAmountMinor,
  parseStatementDate,
  parseStatementPeriodDate,
  resolveStatementPeriod,
} from "./parse-utils.ts";
