import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { deflateRawSync } from "node:zlib";
import { applyPdfColumnMapping, inspectTabularPreview, parseStatementFile, parseStatementWithRegistry, STATEMENT_ADAPTERS } from "../lib/treasury/importers/index.ts";
import { hasXlsxZipSignature, readXlsxRows } from "../lib/treasury/importers/xlsx-reader.ts";
import { classifyStatementRow, hasStatementCurrencyMismatch, parseStatementAmountMinor, parseStatementDate, parseStatementPeriodDate, resolveStatementPeriod } from "../lib/treasury/importers/parse-utils.ts";
import { groupPdfItemsByLine, toStatementPdfItem } from "../lib/treasury/importers/pdf-reader.ts";
import { bancolombiaXlsAdapter, classifyBancolombiaMovement } from "../lib/treasury/importers/bancolombia-xls.ts";
import { genericCsvAdapter, inspectCsvPreview } from "../lib/treasury/importers/generic-csv.ts";
import { nequiPdfAdapter } from "../lib/treasury/importers/pdf-nequi.ts";
import { nuPdfAdapter } from "../lib/treasury/importers/pdf-nu.ts";
import { luloPdfAdapter } from "../lib/treasury/importers/pdf-lulo.ts";
import {
  assignSameDayOrdinals,
  buildImportBatchPayload,
  computeDedupFingerprint,
  detectInternalTransferMatches,
  matchProvisionalStatementRows,
  statementMatchRange,
  evaluateMathGate,
  isVerifiedZeroActivity,
  statementPredatesOpeningBalance,
} from "../lib/treasury/reconcile.ts";

const contractFixtures = [];

function contract(statement, discrepancy = 0) {
  contractFixtures.push({ statement, discrepancy });
  return statement;
}

async function assertStatementContract(statement, discrepancy) {
  for (const amount of [statement.openingBalanceMinor, statement.closingBalanceMinor]) {
    if (amount !== null) assert.ok(Number.isSafeInteger(amount), statement.adapterId);
  }
  for (const date of [statement.periodStart, statement.periodEnd]) {
    if (date !== null) assert.equal(parseStatementDate(date), date, statement.adapterId);
  }
  for (const row of statement.rows) {
    assert.equal(parseStatementDate(row.bookingDate), row.bookingDate, statement.adapterId);
    assert.ok(Number.isSafeInteger(row.amountMinor), statement.adapterId);
    if (row.rawBalanceMinor != null) assert.ok(Number.isSafeInteger(row.rawBalanceMinor), statement.adapterId);
    assert.ok(row.description.trim(), statement.adapterId);
  }

  const fingerprints = async (rows) => {
    const ordinals = assignSameDayOrdinals(rows);
    return Promise.all(rows.map((row, index) => computeDedupFingerprint({
      ...row, accountId: "contract-account", sameDayOrdinal: ordinals[index],
    })));
  };
  const actual = await fingerprints(statement.rows);
  assert.deepEqual(await fingerprints(structuredClone(statement.rows)), actual, statement.adapterId);
  assert.equal(new Set(actual).size, actual.length, statement.adapterId);
  const gate = evaluateMathGate(statement);
  if (statement.openingBalanceMinor !== null && statement.closingBalanceMinor !== null) {
    assert.equal(gate.discrepancyMinor, discrepancy, statement.adapterId);
    assert.equal(gate.status, discrepancy === 0 ? "passed" : "failed", statement.adapterId);
  } else {
    assert.equal(gate.status, "unavailable", statement.adapterId);
  }
}

test.after(async () => {
  const covered = new Set(contractFixtures.map(({ statement }) => statement.adapterId));
  for (const { id } of STATEMENT_ADAPTERS) assert.ok(covered.has(id), `Missing contract fixture for ${id}`);
  for (const { statement, discrepancy } of contractFixtures) await assertStatementContract(statement, discrepancy);
});

test("core readers contain no institution names or statement fingerprints", () => {
  const profileText = /bancolombia|banco de bogot|bancodebogota|global66|lulo|nequi|guama|dale!|rappicard|rappicuenta|rappipay|davivienda|\bnu\b|dispapeles|jasperreports|reportlab|alcancias asociadas|deuda restante|saldo al corte|detalle transacciones/i;
  for (const filename of ["pdf-reader.ts", "pdf-browser.ts", "xlsx-reader.ts", "csv-reader.ts", "parse-utils.ts"]) {
    const source = readFileSync(new URL(`../lib/treasury/importers/${filename}`, import.meta.url), "utf8");
    assert.doesNotMatch(source, profileText, filename);
  }
});

test("parseStatementAmountMinor normalizes Colombian and US number formats into exact integer minor units", () => {
  assert.equal(parseStatementAmountMinor("$112.036,77"), 11203677);
  assert.equal(parseStatementAmountMinor("-$1.250.000"), -125000000);
  assert.equal(parseStatementAmountMinor("($45.000,00)"), -4500000);
  assert.equal(parseStatementAmountMinor("3,865,012.35"), 386501235);
  assert.equal(parseStatementAmountMinor("-12.50 USD"), -1250);
  assert.equal(parseStatementAmountMinor("0,00"), 0);
  assert.equal(parseStatementAmountMinor("-$\u00a029.100,00"), -2910000);
  assert.equal(parseStatementAmountMinor("$\u00a00,01"), 1);
  for (const [raw, minor] of [
    ["€1.234,56", 123456], ["US$ 1,234.56", 123456], ["+ 0.01", 1],
    ["COP $15.900", 1590000], ["USD .10", 10], ["− EUR 1,00", -100],
  ]) assert.equal(parseStatementAmountMinor(raw), minor);
  assert.throws(() => parseStatementAmountMinor("10.1234"));
});

test("parseStatementDate parses ISO, DD/MM/YYYY, and Spanish/English month names", () => {
  assert.equal(parseStatementDate("2026-11-15"), "2026-11-15");
  assert.equal(parseStatementDate("30\u00a0Nov,\u00a02026"), "2026-11-30");
  assert.equal(parseStatementDate("15/11/2026"), "2026-11-15");
  assert.equal(parseStatementDate("05 NOV 2026"), "2026-11-05");
  assert.equal(parseStatementDate("05 DIC", 2026), "2026-12-05");
  assert.equal(parseStatementDate("invalid"), null);
  assert.equal(parseStatementDate("2026-11-15 08:02:45"), "2026-11-15");
  assert.equal(parseStatementDate("01-Sep-2026"), "2026-09-01");
  assert.equal(parseStatementDate("29-Dic-2026"), "2026-12-29");
  assert.equal(parseStatementDate("04 dic. 2026"), "2026-12-04");
  assert.equal(parseStatementDate("04 Dec, 2026"), "2026-12-04");
  const period = resolveStatementPeriod("31/12/2026", "2/01");
  assert.equal(parseStatementPeriodDate("1/01", period), "2027-01-01");
  assert.equal(parseStatementDate("2026-02-29"), null);
});

test("bancolombiaXlsAdapter parses HTML-table XLS export and passes Math Gate to the cent", () => {
  const html = `
    <table>
      <tr><td>Bancolombia</td><td>Extracto Cuenta Ahorros</td></tr>
      <tr><td>Saldo anterior</td><td>$1.000.000,00</td></tr>
      <tr><th>Fecha</th><th>Descripcion</th><th>Valor</th><th>Saldo</th></tr>
      <tr><td>2026/11/02</td><td>PAGO NOMINA ACME</td><td>$500.000,00</td><td>$1.500.000,00</td></tr>
      <tr><td>2026/11/05</td><td>COMPRA D1 CHAPINERO</td><td>-$112.036,77</td><td>$1.387.963,23</td></tr>
      <tr><td>2026/11/05</td><td>IMPUESTO 4X1000 GMF</td><td>-$448,15</td><td>$1.387.515,08</td></tr>
      <tr><td>Saldo final</td><td>$1.387.515,08</td></tr>
    </table>
  `;

  const input = { filename: "extracto-bancolombia-nov.xls", format: "xls", currency: "COP", text: html };
  assert.equal(bancolombiaXlsAdapter.detect(input), true);
  const parsed = contract(bancolombiaXlsAdapter.parse(input));
  assert.equal(parsed.rows.length, 3);
  assert.equal(parsed.rows[0].amountMinor, 50000000);
  assert.equal(parsed.rows[1].amountMinor, -11203677);
  assert.equal(parsed.rows[2].suggestedKind, "fee_or_tax");
  assert.equal(parsed.rows[2].suggestedCategorySlug, "gmf");

  const gate = evaluateMathGate(parsed);
  assert.equal(gate.status, "passed");
  assert.equal(gate.discrepancyMinor, 0);
});

test("genericCsvAdapter inspects headers and parses US-formatted Global66 CSV", () => {
  const csv = [
    "Date,Description,Amount,Balance",
    "2026-11-01,Wire transfer received,1000.00,1000.00",
    "2026-11-03,\"Cloud hosting, US\",-42.50,957.50",
  ].join("\n");

  const preview = inspectCsvPreview(csv);
  assert.equal(preview.delimiter, ",");
  assert.deepEqual(preview.headers, ["Date", "Description", "Amount", "Balance"]);

  const parsed = contract(genericCsvAdapter.parse({
    filename: "global66-usd.csv",
    format: "csv",
    currency: "USD",
    text: csv,
  }));
  assert.equal(parsed.rows.length, 2);
  assert.equal(parsed.rows[1].description, "Cloud hosting, US");
  assert.equal(parsed.rows[1].amountMinor, -4250);
  assert.equal(evaluateMathGate(parsed).status, "passed");
});

test("nequiPdfAdapter parses synthetic PdfTextItem coordinates and passes Math Gate", () => {
  const items = [
    { page: 1, x: 40, y: 780, str: "NEQUI - Extracto Mensual" },
    { page: 1, x: 40, y: 750, str: "Saldo anterior" },
    { page: 1, x: 420, y: 750, str: "$200.000,00" },
    { page: 1, x: 40, y: 700, str: "03/11/2026" },
    { page: 1, x: 110, y: 700, str: "Pago QR Cafe Local" },
    { page: 1, x: 350, y: 700, str: "-$18.500,00" },
    { page: 1, x: 440, y: 700, str: "$181.500,00" },
    { page: 1, x: 40, y: 680, str: "10/11/2026" },
    { page: 1, x: 110, y: 680, str: "Recarga PSE" },
    { page: 1, x: 350, y: 680, str: "+$50.000,00" },
    { page: 1, x: 440, y: 680, str: "$231.500,00" },
    { page: 1, x: 40, y: 620, str: "Saldo final" },
    { page: 1, x: 420, y: 620, str: "$231.500,00" },
  ];

  const input = { filename: "extracto-nequi.pdf", format: "pdf", currency: "COP", pdfItems: items };
  assert.equal(nequiPdfAdapter.detect(input), true);
  const parsed = contract(nequiPdfAdapter.parse(input));
  assert.equal(parsed.rows.length, 2);
  assert.equal(evaluateMathGate(parsed).status, "passed");
});

test("nuPdfAdapter parses Tarjeta Nu with Deuda restante and sub-rows without double counting", () => {
  const items = [
    { page: 1, x: 40, y: 780, str: "Nu Colombia - Estado de Cuenta Tarjeta de Credito 2026" },
    { page: 1, x: 40, y: 750, str: "Saldo anterior" },
    { page: 1, x: 420, y: 750, str: "$300.000,00" },
    { page: 1, x: 40, y: 710, str: "04 NOV" },
    { page: 1, x: 100, y: 710, str: "AMAZON PRIME VIDEO" },
    { page: 1, x: 420, y: 710, str: "$24.900,00" },
    { page: 1, x: 100, y: 695, str: "\u21AA Cuota 1 de 1" },
    { page: 1, x: 40, y: 670, str: "12 NOV" },
    { page: 1, x: 100, y: 670, str: "PAGO RECIBIDO PSE" },
    { page: 1, x: 420, y: 670, str: "-$200.000,00" },
    { page: 1, x: 40, y: 610, str: "Deuda restante" },
    { page: 1, x: 420, y: 610, str: "$124.900,00" },
  ];

  const input = { filename: "nu-nov-2026.pdf", format: "pdf", currency: "COP", pdfItems: items };
  assert.equal(nuPdfAdapter.detect(input), true);
  const parsed = contract(nuPdfAdapter.parse(input));
  assert.equal(parsed.rows.length, 2);
  assert.equal(parsed.rows[0].amountMinor, -2490000);
  assert.equal(parsed.rows[0].description, "AMAZON PRIME VIDEO (Cuota 1 de 1)");
  assert.equal(parsed.rows[1].amountMinor, 20000000);
  assert.equal(parsed.rows[1].suggestedKind, "card_payment");
  assert.equal(parsed.closingLabel, "Deuda restante");
  assert.equal(parsed.expectedAccountType, "liability_credit_card");

  const gate = evaluateMathGate(parsed);
  assert.equal(gate.status, "passed");
  assert.equal(gate.openingBalanceMinor, -30000000);
  assert.equal(gate.closingBalanceMinor, -12490000);
});

test("luloPdfAdapter parses Lulo Bank PDF statement and detects Math Gate discrepancy when tampered", () => {
  const items = [
    { page: 1, x: 40, y: 780, str: "Lulo Bank S.A. - Extracto" },
    { page: 1, x: 40, y: 750, str: "Saldo anterior" },
    { page: 1, x: 420, y: 750, str: "$500.000,00" },
    { page: 1, x: 40, y: 710, str: "2026-11-15" },
    { page: 1, x: 110, y: 710, str: "RENDIMIENTOS LULO" },
    { page: 1, x: 420, y: 710, str: "+$4.250,00" },
    { page: 1, x: 40, y: 650, str: "Saldo final" },
    { page: 1, x: 420, y: 650, str: "$505.000,00" },
  ];

  const input = { filename: "lulo-nov.pdf", format: "pdf", currency: "COP", pdfItems: items };
  assert.equal(luloPdfAdapter.detect(input), true);
  const parsed = contract(luloPdfAdapter.parse(input), 75000);
  const gate = evaluateMathGate(parsed);
  assert.equal(gate.status, "failed");
  assert.equal(gate.discrepancyMinor, 75000);
});

test("dedup_fingerprint with same_day_ordinal preserves two identical same-day purchases and deduplicates re-imports", async () => {
  const rows = [
    { bookingDate: "2026-11-14", description: "CAFE JUAN VALDEZ", amountMinor: -1200000 },
    { bookingDate: "2026-11-14", description: "CAFE JUAN VALDEZ", amountMinor: -1200000 },
  ];
  const ordinals = assignSameDayOrdinals(rows);
  assert.deepEqual(ordinals, [1, 2]);

  const fp1 = await computeDedupFingerprint({ accountId: "acc-1", ...rows[0], sameDayOrdinal: ordinals[0] });
  const fp2 = await computeDedupFingerprint({ accountId: "acc-1", ...rows[1], sameDayOrdinal: ordinals[1] });
  const fp1Reimport = await computeDedupFingerprint({ accountId: "acc-1", ...rows[0], sameDayOrdinal: 1 });

  assert.notEqual(fp1, fp2);
  assert.equal(fp1, fp1Reimport);
  assert.equal(fp1.length, 64);
});

test("detectInternalTransferMatches flags opposite-amount postings within four days and builds balanced batch", () => {
  const recentLedger = [
    {
      id: "je-1",
      booking_date: "2026-11-12",
      entry_kind: "card_payment",
      status: "reconciled",
      description: "Pago Nu",
      category_slug: "card_payment",
      source: "manual",
      reversal_of_id: null,
      is_reversed: false,
      created_at: "2026-11-12T12:00:00Z",
      postings: [
        {
          id: 1,
          account_id: "acc-bank",
          account_name: "Bancolombia Ahorros",
          institution: "Bancolombia",
          account_type: "asset_bank",
          is_system: false,
          currency: "COP",
          amount_minor: -20000000,
        },
      ],
    },
  ];

  const matches = detectInternalTransferMatches(
    [
      { bookingDate: "2026-11-13", amountMinor: 20000000 },
      { bookingDate: "2026-11-20", amountMinor: 20000000 },
    ],
    recentLedger,
    "acc-nu",
    "COP",
    true,
  );
  assert.equal(matches[0]?.counterpartyAccountId, "acc-bank");
  assert.equal(matches[0]?.suggestedKind, "card_payment");
  assert.equal(matches[1], null);

  const payload = buildImportBatchPayload({
    account: { id: "acc-nu", currency: "COP" },
    statement: {
      adapterId: "nu-pdf",
      adapterLabel: "Nu",
      sourceFormat: "pdf",
      currency: "COP",
      periodStart: "2026-11-01",
      periodEnd: "2026-11-30",
      openingBalanceMinor: -30000000,
      closingBalanceMinor: -10000000,
      rows: [],
      warnings: [],
    },
    filename: "nu-nov.pdf",
    fileSha256: "a".repeat(64),
    rows: [
      {
        index: 0,
        bookingDate: "2026-11-13",
        description: "PAGO RECIBIDO PSE",
        amountMinor: 20000000,
        entryKind: "card_payment",
        categorySlug: "card_payment",
        dedupFingerprint: "b".repeat(64),
        sameDayOrdinal: 1,
        counterpartyAccountId: "acc-bank",
        transferMatch: matches[0],
        include: true,
      },
    ],
  });

  assert.equal(payload.entries.length, 1);
  const sum = payload.entries[0].postings.reduce((acc, p) => acc + p.amount_minor, 0);
  assert.equal(sum, 0);
});

function xlsxZip(files) {
  const localParts = [];
  const directoryParts = [];
  let offset = 0;
  let directorySize = 0;
  for (const { path, xml, method = 0, declaredSize, localExtra = Buffer.alloc(0) } of files) {
    const name = Buffer.from(path);
    const plain = Buffer.from(xml);
    const data = method === 8 ? deflateRawSync(plain) : plain;
    const size = declaredSize ?? plain.length;
    const crc = crc32(plain);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(size, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(localExtra.length, 28);
    localParts.push(local, name, localExtra, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(size, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt32LE(offset, 42);
    directoryParts.push(central, name);
    offset += local.length + name.length + localExtra.length + data.length;
    directorySize += central.length + name.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directorySize, 12);
  end.writeUInt32LE(offset, 16);
  return Uint8Array.from(Buffer.concat([...localParts, ...directoryParts, end])).buffer;
}

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

const headings = ["FECHA", "DESCRIPCIÓN", "SUCURSAL", "DCTO.", "VALOR", "SALDO"];

function spreadsheetXml(grid) {
  const rows = grid.map((cells, index) => {
    const number = index + 1;
    const xml = cells.map((cell, column) => {
      if (!cell) return "";
      const ref = String.fromCharCode(65 + column) + number;
      const value = cell.value ?? cell;
      const encoded = value.replaceAll("&", "&amp;").replaceAll("<", "&lt;");
      const kind = cell.type ?? "str";
      return kind === "inlineStr"
        ? '<x:c r="' + ref + '" t="inlineStr"><x:is><x:t>' + encoded + '</x:t></x:is></x:c>'
        : '<x:c r="' + ref + '" t="' + kind + '"><x:v>' + encoded + '</x:v></x:c>';
    }).join("");
    return '<x:row r="' + number + '">' + xml + "</x:row>";
  }).join("");
  return '<x:worksheet xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><x:sheetData>' +
    rows + "</x:sheetData></x:worksheet>";
}

test("Bancolombia XLSX parses ZIP cell types, repeated headers and a December–January period", async () => {
  const xml = spreadsheetXml([
    ["Información Cliente:"],
    ["Información General:"],
    ["DESDE", "2026/12/20", "HASTA", "2027/01/19"],
    ["SALDO ANTERIOR", "TOTAL ABONOS", "TOTAL CARGOS", "SALDO ACTUAL"],
    ["1,596,521.09", "300.00", "20.01", "1,596,801.08"],
    ["Movimientos:"],
    headings,
    ["30/12", { type: "s", value: "0" }, "MEDELLIN", null, { type: "n", value: "300" }, "1,596,821.09"],
    ["31/12", "MOVIMIENTO EN CERO", null, null, ".00", "1,596,821.09"],
    [],
    ["Información Cliente:"],
    ["Información General:"],
    ["Movimientos:"],
    headings,
    ["2/01", { type: "inlineStr", value: "Café & mercado" }, null, null, "-20.01", "1,596,801.08"],
    ["FIN ESTADO DE CUENTA"],
    ["3/01", "DEBE IGNORARSE", null, null, "1.00", "1,596,802.08"],
  ]);
  const buffer = xlsxZip([
    { path: "xl/worksheets/sheet1.xml", xml: spreadsheetXml([["Secondary worksheet"]]) },
    { path: "xl/worksheets/movimientos.xml", xml, method: 8 },
    { path: "xl/workbook.xml", xml: '<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Movimientos" r:id="rId2"/></sheets></workbook>' },
    { path: "xl/_rels/workbook.xml.rels", xml: '<Relationships><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/movimientos.xml"/></Relationships>' },
    { path: "xl/sharedStrings.xml", xml: '<x:sst xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><x:si><x:r><x:t>PAGO </x:t></x:r><x:r><x:t>NÓMINA</x:t></x:r></x:si></x:sst>' },
  ]);

  assert.equal(hasXlsxZipSignature(buffer), true);
  assert.equal(hasXlsxZipSignature(new Uint8Array([1, 2, 3, 4]).buffer), false);
  const spreadsheetRows = await readXlsxRows(buffer);
  assert.equal(spreadsheetRows[7][1], "PAGO NÓMINA");
  assert.equal(spreadsheetRows[7][4], "300");
  const parsed = contract(parseStatementWithRegistry({ filename: "extracto.xlsx", format: "xls", currency: "COP", spreadsheetRows }));
  assert.equal(parsed.adapterId, "bancolombia-xls");
  assert.equal(parsed.sourceFormat, "xls");
  assert.equal(parsed.periodStart, "2026-12-20");
  assert.equal(parsed.periodEnd, "2027-01-19");
  assert.equal(parsed.openingBalanceMinor, 159652109);
  assert.equal(parsed.closingBalanceMinor, 159680108);
  assert.deepEqual(parsed.rows.map((row) => [row.bookingDate, row.description, row.amountMinor]), [
    ["2026-12-30", "PAGO NÓMINA", 30000],
    ["2027-01-02", "Café & mercado", -2001],
  ]);
  assert.equal(parsed.rows.at(-1).rawBalanceMinor, 159680108);
  assertExactBalance(parsed);
});

test("Bancolombia XLSX reads local extras, BOM and absolute relationships with sequential cells", async () => {
  const cell = (value) => '<x:c t="str"><x:v>' + value + "</x:v></x:c>";
  const row = (...values) => "<x:row>" + values.map(cell).join("") + "</x:row>";
  const xml = '<x:worksheet xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><x:sheetData>' +
    row("DESDE", "2026/10/01", "HASTA", "2026/10/31") +
    row("SALDO ANTERIOR", "TOTAL ABONOS", "TOTAL CARGOS", "SALDO ACTUAL") +
    '<x:row />' + row("150.00", ".00", "12.50", "137.50") +
    row(...headings) +
    '<x:row /><x:row/>' + row("3/10", "COMPRA LOCAL", "", "", "-12.50", "137.50") +
    '<x:row />' + row("FIN ESTADO DE CUENTA") +
    "</x:sheetData></x:worksheet>";
  const localExtra = Buffer.alloc(28);
  localExtra.writeUInt16LE(0xa11e, 0);
  localExtra.writeUInt16LE(24, 2);
  const worksheetType = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet";
  for (const sheetId of ["rId1", "missingRelationship"]) {
    const sheets = '<sheet name="Extracto" r:id="' + sheetId + '"/>' +
      (sheetId === "rId1" ? '<sheet name="Unrelated" r:id="rId0"/>' : "");
    const archive = xlsxZip([
      { path: "xl/worksheets/sheet1.xml", xml: "\uFEFF" + xml, method: 8, localExtra },
      { path: "xl/worksheets/sheet0.xml", xml: spreadsheetXml([["Unrelated sheet"]]), localExtra },
      {
        path: "xl/workbook.xml",
        xml: '<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>' +
          sheets + "</sheets></workbook>",
        localExtra,
      },
      {
        path: "xl/_rels/workbook.xml.rels",
        xml: '\uFEFF<?xml version="1.0" encoding="UTF-8"?><Relationships>' +
          '<Relationship Id="rId1" Type="' + worksheetType + '" Target="/xl/worksheets/sheet1.xml"/>' +
          '<Relationship Id="rId0" Type="' + worksheetType + '" Target="worksheets/sheet0.xml"/></Relationships>',
        method: 8,
        localExtra,
      },
    ]);
    const view = new DataView(archive);
    const directoryStart = view.getUint32(view.byteLength - 6, true);
    assert.equal(view.getUint16(28, true), 28);
    assert.equal(view.getUint16(directoryStart + 30, true), 0);

    const spreadsheetRows = await readXlsxRows(archive);
    assert.deepEqual(spreadsheetRows[2], ["150.00", ".00", "12.50", "137.50"]);
    assert.deepEqual(spreadsheetRows[4], ["3/10", "COMPRA LOCAL", "", "", "-12.50", "137.50"]);
    const parsed = contract(parseStatementWithRegistry({ filename: "extracto.xlsx", format: "xls", currency: "COP", spreadsheetRows }));
    assert.equal(parsed.rows[0].description, "COMPRA LOCAL");
    assert.equal(parsed.openingBalanceMinor, 15000);
    assertExactBalance(parsed);
  }
});

function unbrandedWorkbookFixture() {
  const opening = 159652109;
  const closing = 231051945;
  const totalCredits = 1930379754;
  const totalDebits = 1858979918;
  const pageHeaders = [
    [],
    ["Información Cliente:"],
    ["Titular de ejemplo"],
    [],
    ["Información General:"],
    ["PERÍODO DEL EXTRACTO"],
    ["DESDE", "HASTA", "TIPO CUENTA", "NRO CUENTA", "SUCURSAL"],
    ["2026/06/30", "2026/09/30", "CUENTA DE AHORROS", "10000000001", "SUCURSAL EJEMPLO"],
    [],
    ["Resumen:"],
    ["SALDO ANTERIOR", "TOTAL ABONOS", "TOTAL CARGOS", "SALDO ACTUAL", "SALDO PROMEDIO", "CUPO SUGERIDO", "INTERESES", "RETEFUENTE"],
    ["1,596,521.09", "19,303,797.54", "18,589,799.18", "2,310,519.45", "411,244", ".00", "51.44", ".00"],
    [],
    ["Movimientos:"],
    headings,
  ];
  const middleCredits = 363;
  const amounts = [173, -2000000, ...Array(middleCredits).fill(1), totalCredits - 173 - middleCredits, -totalDebits + 2000000];
  const formatMinor = (value) => {
    const absolute = Math.abs(value);
    const units = Math.floor(absolute / 100).toLocaleString("en-US");
    return (value < 0 ? "-" : "") + units + "." + String(absolute % 100).padStart(2, "0");
  };
  const grid = [];
  let balance = opening;
  for (const [index, amount] of amounts.entries()) {
    if (index % 55 === 0) grid.push(...pageHeaders);
    balance += amount;
    const date = index < 2 ? "1/07" : index < 110 ? "31/07" : index < 220 ? "29/08" : "30/09";
    const description = ["ABONO INTERESES AHORROS", "TRANSF A TITULAR DE EJEMPLO"][index] ?? "MOVIMIENTO DE EJEMPLO";
    grid.push([date, description, "", "", formatMinor(amount), formatMinor(balance)]);
  }
  grid.push(["", "FIN ESTADO DE CUENTA"], ["30/09", "MOVIMIENTO POSTERIOR", "", "", "1.00", "1.00"]);

  const localExtra = Buffer.alloc(28);
  localExtra.writeUInt16LE(0xa220, 0);
  localExtra.writeUInt16LE(24, 2);
  const worksheet = '<x:worksheet xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><x:sheetData>' +
    grid.map((row) => row.length
      ? "<x:row>" + Array.from({ length: 8 }, (_, col) => '<x:c t="str"><x:v>' + (row[col] ?? "") + "</x:v></x:c>").join("") + "</x:row>"
      : "<x:row />").join("") +
    "</x:sheetData></x:worksheet>";
  const files = [
    {
      path: "xl/workbook.xml", method: 8, localExtra,
      xml: '<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Extracto" r:id="rId1"/></sheets></workbook>',
    },
    {
      path: "_rels/.rels", method: 0, localExtra,
      xml: '<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="/xl/workbook.xml"/></Relationships>',
    },
    { path: "xl/worksheets/sheet1.xml", xml: worksheet, method: 8, localExtra },
    {
      path: "xl/_rels/workbook.xml.rels", method: 8, localExtra,
      xml: '\uFEFF<?xml version="1.0" encoding="UTF-8"?><Relationships>' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="/xl/worksheets/sheet1.xml"/></Relationships>',
    },
    { path: "[Content_Types].xml", xml: "<Types/>", method: 8, localExtra },
  ];
  return {
    archive: xlsxZip(files),
    xmlFiles: files.map(({ xml }) => xml),
    opening,
    closing,
    rowCount: amounts.length,
    filename: "Extracto_202609_Cuentas_de_ahorro.xlsx",
  };
}

test("unbranded Bancolombia XLSX dispatches vertical date headers and repeated tables from workbook bytes", async () => {
  const fixture = unbrandedWorkbookFixture();
  assert.doesNotMatch([fixture.filename, ...fixture.xmlFiles].join(" "), /bancolombia/i);
  for (const type of ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", ""]) {
    const file = new File([fixture.archive], fixture.filename, { type });
    const { statement } = await parseStatementFile({
      filename: file.name, format: "xls", currency: "COP", buffer: await file.arrayBuffer(),
    });
    contract(statement);
    assert.equal(statement.adapterId, "bancolombia-xls");
    assert.equal(statement.sourceFormat, "xls");
    assert.equal(statement.periodStart, "2026-06-30");
    assert.equal(statement.periodEnd, "2026-09-30");
    assert.equal(statement.openingBalanceMinor, fixture.opening);
    assert.equal(statement.closingBalanceMinor, fixture.closing);
    assert.equal(statement.rows.length, fixture.rowCount);
    assert.equal(statement.rows[0].bookingDate, "2026-07-01");
    assert.equal(statement.rows[0].suggestedCategorySlug, "other_income");
    assert.equal(statement.rows[1].amountMinor, -2000000);
    assertExactBalance(statement);
  }
});

test("generic XLSX dispatches to the tabular mapper and can remap the amount column", async () => {
  const archive = xlsxZip([{
    path: "xl/worksheets/sheet1.xml", method: 8,
    xml: spreadsheetXml([
      ["Personal export"],
      ["Fecha", "Descripción", "Valor", "Neto"],
      ["05 nov. 2026", "Sample transfer", "10.00", "9.95"],
    ]),
  }]);
  const { input, statement } = await parseStatementFile({
    filename: "personal.xlsx", format: "xls", currency: "COP", buffer: archive,
  });
  contract(statement);
  assert.equal(statement.adapterId, "generic-xlsx");
  assert.equal(statement.sourceFormat, "xls");
  assert.equal(statement.rows[0].amountMinor, 1000);
  const preview = inspectTabularPreview(input);
  assert.deepEqual(preview.headers, ["Fecha", "Descripción", "Valor", "Neto"]);
  const remapped = parseStatementWithRegistry({ ...input, csvMapping: { ...preview.suggestedMapping, amountCol: 3 } });
  assert.equal(remapped.rows[0].amountMinor, 995);
});

test("modern XLSX decodes styled serial dates and auto-maps a four-column generic export", async () => {
  const archive = xlsxZip([
    { path: "xl/", xml: "" },
    { path: "xl/_rels/", xml: "", method: 8 },
    { path: "xl/worksheets/", xml: "" },
    { path: "empty", xml: "" },
    { path: "xl/workbook.xml", xml: '<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Movimientos" r:id="rId1"/></sheets></workbook>' },
    {
      path: "xl/_rels/workbook.xml.rels",
      xml: '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
        '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>' +
        '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>',
    },
    { path: "xl/styles.xml", xml: '<styleSheet><cellStyleXfs><xf numFmtId="0"/></cellStyleXfs><cellXfs count="3"><xf numFmtId="0"/><xf numFmtId="4"/><xf numFmtId="14"/></cellXfs></styleSheet>' },
    {
      path: "xl/sharedStrings.xml",
      xml: '<sst><si><t>Fecha</t></si><si><r><t>Descrip</t></r><r><t>ción</t></r></si><si><t>Referencia</t></si><si><t>Valor</t></si>' +
        '<si><t>Compra electrónica</t></si><si><t>null</t></si><si><t>Abono intereses</t></si><si><t>undefined</t></si></sst>',
    },
    {
      path: "xl/worksheets/sheet1.xml",
      method: 8,
      xml: '<worksheet><sheetData>' +
        '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c><c r="D1" t="s"><v>3</v></c></row>' +
        '<row r="2"><c r="A2" s="2"><v>46356.20833333333</v></c><c r="B2" t="s"><v>4</v></c><c r="C2" t="s"><v>5</v></c><c r="D2" s="1"><v>-29100.00</v></c></row>' +
        '<row r="3"><c r="A3" t="n" s="2"><v>46357.999</v></c><c r="B3" t="s"><v>6</v></c><c r="C3" t="s"><v>7</v></c><c r="D3"><v>0.01</v></c></row>' +
        '</sheetData></worksheet>',
    },
  ]);
  const { input, statement } = await parseStatementFile({
    filename: "movimientos.xlsx", format: "xls", currency: "COP", buffer: archive,
  });
  const preview = inspectTabularPreview(input);
  assert.deepEqual(preview.headers, ["Fecha", "Descripción", "Referencia", "Valor"]);
  assert.deepEqual([preview.suggestedMapping.dateCol, preview.suggestedMapping.descriptionCol, preview.suggestedMapping.amountCol], [0, 1, 3]);
  assert.deepEqual(preview.sampleRows.map((row) => row[2]), ["", ""]);
  assert.equal(statement.adapterId, "generic-xlsx");
  assert.deepEqual(statement.rows.map(({ bookingDate, description, amountMinor }) => [bookingDate, description, amountMinor]), [
    ["2026-11-30", "Compra electrónica", -2910000],
    ["2026-12-01", "Abono intereses", 1],
  ]);
  assert.equal(evaluateMathGate(statement).sumDeltaMinor, -2909999);
});

test("XLSX honors the 1904 epoch and custom styles without treating formatting literals as dates", async () => {
  const buffer = xlsxZip([
    { path: "xl/workbook.xml", xml: '<x:workbook><x:workbookPr date1904="1"/><x:sheets><x:sheet r:id="chosen"/></x:sheets></x:workbook>' },
    {
      path: "xl/_rels/workbook.xml.rels",
      xml: '<Relationships><Relationship Id="chosen" Target="./sheets/export.xml" Type="urn:test/worksheet"/>' +
        '<Relationship Id="styles" Target="../parts/formats.xml" Type="urn:test/styles"/>' +
        '<Relationship Id="shared" Target="../parts/strings.xml" Type="urn:test/sharedStrings"/></Relationships>',
    },
    {
      path: "parts/formats.xml",
      xml: '<x:styleSheet><x:numFmts>' +
        '<x:numFmt numFmtId="164" formatCode="[Blue]dd/mm/yyyy"/>' +
        '<x:numFmt numFmtId="165" formatCode="[Red]0.00 &quot;days&quot;"/>' +
        '</x:numFmts><x:cellXfs><x:xf numFmtId="164"/><x:xf numFmtId="165"/><x:xf numFmtId="46"/></x:cellXfs></x:styleSheet>',
    },
    { path: "parts/strings.xml", xml: "<sst><si><t>Styled shared text</t></si></sst>" },
    {
      path: "xl/sheets/export.xml",
      xml: '<x:worksheet><x:sheetData><x:row />' +
        '<x:row><x:c s="0"><x:v>44894.20833333333</x:v></x:c><x:c s="1"><x:v>44894.5</x:v></x:c>' +
        '<x:c s="2" t="n"><x:v>44895.5</x:v></x:c><x:c s="0" t="s"><x:v>0</x:v></x:c>' +
        '</x:row></x:sheetData></x:worksheet>',
    },
  ]);
  assert.deepEqual(await readXlsxRows(buffer), [["2026-11-30", "44894.5", "2026-12-01", "Styled shared text"]]);
});

test("XLSX enforces the total ZIP limit and the declared size during inflation", async () => {
  const path = "xl/worksheets/sheet1.xml";
  await assert.rejects(readXlsxRows(xlsxZip([
    { path, xml: "<worksheet/>", declaredSize: 11 * 1024 * 1024 },
    { path: "xl/sharedStrings.xml", xml: "<sst/>", declaredSize: 10 * 1024 * 1024 },
  ])), /20 MB uncompressed limit/);
  await assert.rejects(readXlsxRows(xlsxZip([
    { path, xml: spreadsheetXml([["Unexpected extra data"]]), method: 8, declaredSize: 4 },
  ])), /Invalid or unsupported XLSX/);
});

function pdfRow(y, cells, page = 1) {
  return cells.map(([x, str, dy = 0, width]) => ({ str, x, y: y + dy, page, width }));
}

function parsePdf(items, filename = "extracto.pdf", discrepancy = 0) {
  return contract(parseStatementWithRegistry({ filename, format: "pdf", currency: "COP", pdfItems: items }), discrepancy);
}

function assertExactBalance(statement) {
  const gate = evaluateMathGate(statement);
  assert.equal(gate.status, "passed");
  assert.equal(gate.discrepancyMinor, 0);
}

test("Bancolombia PDF rebuilds page-two rows when text items arrive in column order", () => {
  const pageTwo = [
    ...pdfRow(700, [[25, "3/01 TRANSF A", 1.2], [88, "CLIENTE"], [168, "NORTE"], [280, "CALI"], [440, "- 5.01", -0.8], [530, "104.99"]], 2),
    ...pdfRow(687, [[25, "4/01"], [85, "COMPRA EN"], [147, "UBER"], [177, "RIDES"], [280, "CALI", 0.7], [440, "+ 0.01"], [530, "105.00", -1.2]], 2),
  ].sort((a, b) => a.x - b.x);
  const parsed = parsePdf([
    ...pdfRow(780, [[25, "Bancolombia"], [300, "ESTADO DE CUENTA"]]),
    ...pdfRow(755, [[25, "DESDE 2026/12/20"], [300, "HASTA 2027/01/19"]]),
    ...pdfRow(730, [[25, "SALDO ANTERIOR"], [170, "TOTAL ABONOS"], [300, "TOTAL CARGOS"], [440, "SALDO ACTUAL"]]),
    ...pdfRow(718, [[25, "100.00"], [170, "10.01"], [300, "5.01"], [440, "105.00"]]),
    ...pdfRow(700, [[25, "FECHA"], [145, "DESCRIPCIÓN"], [280, "SUCURSAL"], [370, "DCTO."], [440, "VALOR"], [530, "SALDO"]]),
    ...pdfRow(680, [[25, "30/12"], [85, "ABONO INTERESES"], [169, "AHORROS"], [280, "CALI"], [440, "10.00"], [530, "110.00"]]),
    ...pageTwo,
  ]);
  assert.equal(parsed.adapterId, "bancolombia-pdf");
  assert.deepEqual(parsed.rows.map((row) => [row.bookingDate, row.description, row.amountMinor]), [
    ["2026-12-30", "ABONO INTERESES AHORROS", 1000],
    ["2027-01-03", "TRANSF A CLIENTE NORTE", -501],
    ["2027-01-04", "COMPRA EN UBER RIDES", 1],
  ]);
  assertExactBalance(parsed);
});

test("interest credits go to other income while payroll and interest charges retain their categories", () => {
  for (const description of ["ABONO INTERESES AHORROS", "Abono intereses", "Abono intereses cuenta nómina"]) {
    assert.deepEqual(classifyBancolombiaMovement(description, 1), { kind: "income", slug: "other_income" });
    assert.deepEqual(classifyStatementRow(description, 1), { kind: "income", categorySlug: "other_income" });
  }
  assert.equal(classifyBancolombiaMovement("Pago nómina", 100).slug, "salary");
  assert.equal(classifyStatementRow("Pago nómina", 100).categorySlug, "salary");
  assert.equal(classifyBancolombiaMovement("Intereses corrientes", -100).slug, "finance_charges");
  assert.equal(classifyStatementRow("Intereses corrientes", -100).categorySlug, "finance_charges");
});

test("Cuenta Nu uses the combined savings balance and posts undated net adjustments at period end", () => {
  const parsed = parsePdf([
    ...pdfRow(780, [[25, "Cuenta Nu"], [350, "Octubre 2026"]]),
    ...pdfRow(766, [[25, "Periodo: 01 de octubre de 2026 al 31 de octubre de 2026"]]),
    ...pdfRow(751, [[25, "Tu dinero al inicio del mes"], [450, "$100.000,00"]]),
    ...pdfRow(735, [[25, "Saldo final"], [450, "$90.000,00"]]),
    ...pdfRow(720, [[25, "Tu dinero a final del mes"], [450, "$110.249,75"]]),
    ...pdfRow(690, [[25, "07 oct."], [120, "Transferencia recibida"], [450, "+ $10.000,00"]]),
    ...pdfRow(675, [[25, "09 oct."], [120, "Impuesto del 4x1000"], [450, "- $0,25"]]),
    ...pdfRow(620, [[25, "Rendimiento total de tu cuenta"], [450, "$250,00"]]),
    ...pdfRow(604, [[25, "Impuesto del 4x1000"], [450, "$0,25"]]),
    ...pdfRow(588, [[25, "Costos por retiro"], [450, "$0,00"]]),
  ]);

  assert.equal(parsed.adapterId, "nu-pdf");
  assert.equal(parsed.closingBalanceMinor, 11024975);
  assert.deepEqual(parsed.rows.map((row) => [row.bookingDate, row.description, row.amountMinor]), [
    ["2026-10-07", "Transferencia recibida", 1000000],
    ["2026-10-09", "Impuesto del 4x1000", -25],
    ["2026-10-31", "Rendimiento total de tu cuenta", 25000],
  ]);
  assertExactBalance(parsed);
});

test("Cuenta Nu posts nonzero undated GMF and withdrawal charges once", () => {
  const parsed = parsePdf([
    ...pdfRow(780, [[25, "Cuenta Nu"]]),
    ...pdfRow(765, [[25, "Noviembre de 2026"]]),
    ...pdfRow(750, [[25, "Tu dinero al inicio del mes"], [450, "$100,00"]]),
    ...pdfRow(735, [[25, "Tu dinero al final del mes"], [450, "$97,98"]]),
    ...pdfRow(638, [[25, "Impuesto del 4x1000:"], [450, "0,02"]]),
    ...pdfRow(620, [[25, "Costos por retiro"], [450, "-$2,00"]]),
  ]);
  assert.deepEqual(parsed.rows.map((row) => [row.bookingDate, row.description, row.amountMinor, row.suggestedCategorySlug]), [
    ["2026-11-30", "Impuesto del 4x1000", -2, "gmf"],
    ["2026-11-30", "Costos por retiro", -200, "finance_charges"],
  ]);
  assertExactBalance(parsed);
});

test("Lulo savings PDF reads a Spanish abbreviated period and both decimal separators", () => {
  const parsed = parsePdf([
    ...pdfRow(780, [[25, "Lulo Bank"]]),
    ...pdfRow(760, [[25, "01 oct. 2026 / 31 oct. 2026"]]),
    ...pdfRow(750, [[25, "Saldo inicial"], [450, "100.00"]]),
    ...pdfRow(720, [[25, "01 oct. 2026"], [120, "Rendimientos"], [425, "+"], [450, "0.01"]]),
    ...pdfRow(700, [[25, "09 oct. 2026"], [120, "Compra comercio"], [425, "−"], [450, "1,25"]]),
    ...pdfRow(685, [[25, "Saldo final"], [450, "98,76"]]),
  ]);
  assert.equal(parsed.adapterId, "lulo-pdf");
  assert.equal(parsed.periodStart, "2026-10-01");
  assert.equal(parsed.periodEnd, "2026-10-31");
  assert.deepEqual(parsed.rows.map((row) => row.amountMinor), [1, -125]);
  assertExactBalance(parsed);
});

test("Lulo uses the operation date after a transaction ID and reads Saldo al corte below its label", () => {
  const parsed = parsePdf([
    ...pdfRow(780, [[25, "Lulo Bank"]]),
    ...pdfRow(760, [[25, "01 oct. 2026 / 31 oct. 2026"]]),
    ...pdfRow(750, [[25, "Saldo inicial"], [450, "$100.00"]]),
    ...pdfRow(720, [[25, "LULO-140 01 oct. 2026 02 oct. 2026 Rendimientos"], [425, "+"], [450, "0.01"]]),
    ...pdfRow(700, [[25, "302851"], [100, "09 oct. 2026"], [177, "10 oct. 2026"], [252, "Compra comercio"], [425, "-"], [450, "1,25"]]),
    ...pdfRow(685, [[25, "Saldo al corte"]]),
    ...pdfRow(671, [[25, "$98.76"]]),
  ]);
  assert.equal(parsed.adapterId, "lulo-pdf");
  assert.deepEqual(parsed.rows.map((row) => [row.bookingDate, row.description, row.amountMinor]), [
    ["2026-10-01", "Rendimientos", 1],
    ["2026-10-09", "Compra comercio", -125],
  ]);
  assertExactBalance(parsed);
});

test("Lulo reads opening and rightmost closing balances from one summary value row", () => {
  const parsed = parsePdf([
    ...pdfRow(780, [[40, "Lulo Bank"]]),
    ...pdfRow(759, [[40, "01 oct. 2026 / 31 oct. 2026"]]),
    ...pdfRow(728, [
      [40, "Saldo al inicio de mes"], [153, "Operaciones"], [230, "Intereses pagados"],
      [327, "Operaciones"], [415, "Impuestos"], [445, "Saldo al corte"],
    ]),
    ...pdfRow(718.4, [[41, "$103.25"], [153, "$0.01"], [230, "$0.01"], [327, "0.00"], [430, "0.00"], [447, "$103.26"]]),
    ...pdfRow(693, [[40, "ABC-01 05 oct. 2026 05 oct. 2026 Rendimientos"], [404, "+ 0.01"]]),
  ]);
  assert.equal(parsed.adapterId, "lulo-pdf");
  assert.equal(parsed.openingBalanceMinor, 10325);
  assert.equal(parsed.closingBalanceMinor, 10326);
  assert.equal(parsed.rows[0].amountMinor, 1);
  assertExactBalance(parsed);
});

test("Banco de Bogotá SDA anchors same-baseline movement amounts and appends indented continuations", () => {
  const tableHeader = [
    ...pdfRow(710, [[25, "Fecha Cod Trans Descripción del Movimiento"], [251, "Ciudad Oficina/Canal Documento Valor Saldo"]]),
  ];
  const parsed = parsePdf([
    ...pdfRow(790, [[25, "Banco de Bogotá"], [300, "Extracto Cuenta Ahorros"]]),
    ...pdfRow(770, [[25, "FECHA EXTRACTO 19/01/2027"]]),
    ...pdfRow(755, [[25, "Desde: 20/12"], [260, "Hasta: 19/01"]]),
    ...pdfRow(740, [[25, "Saldo Inicial: $1,430.58"], [310, "Saldo Final: $0.58"]]),
    ...tableHeader,
    ...pdfRow(680, [[25, "30/12 12AB Transferencia enviada"], [240, "Bogota Bogota Móvil 012345 -1,000.00 430.58"]]),
    ...pdfRow(672, [[90, "a proveedor"], [151, "local"]]),
    ...pdfRow(664, [[90, "por canal virtual"]]),
    ...pdfRow(653, [[240, "Bogota Bogota Oficina 10.00 430.58"]]),
    ...pdfRow(647, [[25, "Página 1 de 2"]]),
    ...tableHeader.map((item) => ({ ...item, page: 2 })),
    ...pdfRow(700, [[25, "04/01 GT09 Cobro 4x1.000"], [248, "Bogota"], [323, "Sucursal"], [475, "- 430.00"], [541, "0.58"]], 2),
    ...pdfRow(692, [[90, "GMF"]], 2),
    ...pdfRow(640, [[25, "Alcancías asociadas a tu cuenta"]], 2),
    ...pdfRow(620, [[25, "05/01 AB01 Alcancía"], [240, "Bogota Bogota 999.99 999.99"]], 2),
  ]);
  assert.equal(parsed.adapterId, "bogota-savings-pdf");
  assert.equal(parsed.periodStart, "2026-12-20");
  assert.equal(parsed.periodEnd, "2027-01-19");
  assert.equal(parsed.openingBalanceMinor, 143058);
  assert.equal(parsed.closingBalanceMinor, 58);
  assert.deepEqual(parsed.rows.map((row) => [row.bookingDate, row.description, row.amountMinor, row.rawBalanceMinor]), [
    ["2026-12-30", "Transferencia enviada a proveedor local por canal virtual", -100000, 43058],
    ["2027-01-04", "Cobro 4x1.000 GMF", -43000, 58],
  ]);
  assert.equal(parsed.rows[1].suggestedKind, "fee_or_tax");
  assert.equal(parsed.rows[1].suggestedCategorySlug, "gmf");
  assertExactBalance(parsed);
});

test("Banco de Bogotá SDA detects image-logo statements and reconciles wrapped movements", () => {
  const movements = [
    ["01/11 0910", "Débito", "por servicio", "-1.00", "1,429.58"],
    ["02/11 GT08", "Retiro", "por canal virtual", "-1.00", "1,428.58"],
    ["03/11 GT09", "Cobro", "4x1000 GMF", "-0.50", "1,428.08"],
    ["04/11 0472", "Abono", "por transferencia", "910.50", "2,338.58"],
    ["05/11 0386", "Abono", "por devolución", "1.00", "2,339.58"],
    ["06/11 0180", "Depósito", "por ingreso", "633,000.00", "635,339.58"],
    ["07/11 0593", "Transferencia", "a comercio", "-300.00", "635,039.58"],
    ["08/11 0283", "Compra", "con tarjeta", "-1.25", "635,038.33"],
  ];
  const items = [
    ...pdfRow(790, [[40, "Extracto Cuenta Ahorros"]]),
    ...pdfRow(770, [[40, "FECHA EXTRACTO: 30/11/2026"]]),
    ...pdfRow(751, [[40, "Desde: 01/11"], [245.5, "Hasta: 30/11"]]),
    ...pdfRow(733, [[40, "Saldo Inicial: $1,430.58"], [245.5, "Total 4x1000 GMF: $0.50"], [415, "Saldo Final: $635,038.33"]]),
    ...movements.flatMap(([dateCode, first, wrap, amount, balance], index) => {
      const y = 698 - 23 * index;
      const movement = index === 5
        ? pdfRow(y, [[40, dateCode], [90.7, first + " " + amount + " " + balance]])
        : pdfRow(y, [[40, dateCode], [90.7, first], [245.5, "Bogota Oficina " + amount + " " + balance, -2.4]]);
      return [...movement, ...pdfRow(y - 8, [[90.7, wrap]])];
    }),
    ...pdfRow(485, [[40, "Alcancias asociadas a tu cuenta"]]),
    ...pdfRow(463, [[40, "09/11 0472"], [90.7, "Alcancía"], [245.5, "99.00 99.00"]]),
  ].sort((a, b) => a.x - b.x);
  for (const fixture of [
    items,
    [...items.filter((item) => !item.str.startsWith("Total 4x1000")), ...pdfRow(800, [[245.5, "www.bancodebogota.com"]])],
  ]) {
    const parsed = parsePdf(fixture);
    assert.equal(parsed.adapterId, "bogota-savings-pdf");
    assert.equal(parsed.openingBalanceMinor, 143058);
    assert.equal(parsed.closingBalanceMinor, 63503833);
    assert.deepEqual(parsed.rows.map((row) => row.description), movements.map(([, first, wrap]) => first + " " + wrap));
    assert.deepEqual(parsed.rows.map((row) => row.amountMinor), [-100, -100, -50, 91050, 100, 63300000, -30000, -125]);
    assert.equal(parsed.rows[2].suggestedCategorySlug, "gmf");
    assertExactBalance(parsed);
  }
});

test("Banco de Bogotá SDA dispatches month-first periods and filters rotated margin stamps", () => {
  const movements = [
    ["01/07", "0910", "Débito", "por servicio", "-1.00", "1,429.58"],
    ["02/07", "GT08", "Retiro", "por canal virtual", "-1.00", "1,428.58"],
    ["03/07", "GT09", "Cobro", "4x1000 GMF", "-0.50", "1,428.08"],
    ["04/07", "0472", "Compra", "en comercio", "-2,271.50", "-843.42"],
    ["05/08", "0386", "Abono", "por devolución", "1.00", "-842.42"],
    ["06/08", "0180", "Depósito", "por ingreso", "633,000.00", "632,157.58"],
    ["07/09", "0593", "Transferencia", "a comercio", "-1,263,000.00", "-630,842.42"],
    ["08/09", "0283", "Compra", "con tarjeta", "-1.00", "-630,843.42"],
  ];
  const raw = [
    ...pdfRow(720, [[40, "Extracto Cuenta Ahorros"]]),
    ...pdfRow(660, [[40, "Titular de ejemplo"], [360, "FECHA EXTRACTO"], [444, "Julio   -    Septiembre  2026"]]),
    ...pdfRow(651, [[40, "Dirección de ejemplo"], [360, "Desde:  Julio  01"], [483, "Hasta:   Septiembre  30"]]),
    ...pdfRow(640, [[40, "Saldo Inicial: 1,430.58"], [245.5, "Total  4x1000 GMF: 0.50"], [455, "Saldo Final: -630,843.42"]]),
    ...movements.flatMap(([date, code, desc, wrap, amount, balance], index) => {
      const page = index < 4 ? 1 : 2;
      const y = 601 - 21 * (index % 4);
      const offsetX = page === 1 ? 0 : 19;
      const document = code === "GT08" || code === "GT09" ? [] : [[416 + offsetX, "000000"]];
      return [
        ...pdfRow(y, [[40 + offsetX, date], [70 + offsetX, code], [90.7 + offsetX, desc],
          [245.5 + offsetX, "Bogota"], [317 + offsetX, "Siete Agosto"], ...document,
          [462 + offsetX, amount, -2.3], [540 + offsetX, balance, -2.4]], page),
        ...pdfRow(y - 8, [[90.7 + offsetX, wrap]], page),
      ];
    }),
    ...pdfRow(503, [[59, "FIN MOVIMIENTOS"]], 2),
    ...pdfRow(484, [[59, "09/09 0472 No importar"], [264.5, "10.00 10.00"]], 2),
    ...pdfRow(720, [[40, "Alcancias asociadas a tu cuenta"]], 3),
    ...pdfRow(690, [[40, "10/09 0472 Alcancía"], [245.5, "20.00 20.00"]], 3),
  ].map((item) => ({ str: item.str, width: item.str.length * 4, page: item.page, transform: [9, 0, 0, 9, item.x, item.y] }));
  raw.push(
    { str: "778913 3-4", width: 40, page: 2, transform: [0, 9, -9, 0, 12, 600.86] },
    { str: "Margen fuera de página", width: 40, page: 2, transform: [9, 0, 0, 9, -3, 580] },
  );
  const items = raw.map((item) => toStatementPdfItem(item, item.page)).filter(Boolean);
  assert.equal(items.length, raw.length - 2);
  for (const fixture of [items, items.filter((item) => item.str !== "Extracto Cuenta Ahorros")]) {
    const parsed = parsePdf(fixture, "Extracto_Cuenta_SDA_unlocked.pdf");
    assert.equal(parsed.adapterId, "bogota-savings-pdf");
    assert.equal(parsed.periodStart, "2026-07-01");
    assert.equal(parsed.periodEnd, "2026-09-30");
    assert.equal(parsed.rows.length, 8);
    assert.deepEqual(parsed.rows.map((row) => row.description), movements.map(([, , desc, wrap]) => desc + " " + wrap));
    assert.equal(parsed.rows[2].suggestedCategorySlug, "gmf");
    assert.equal(parsed.rows[3].rawBalanceMinor, -84342);
    assert.equal(parsed.rows.at(-1).rawBalanceMinor, -63084342);
    assertExactBalance(parsed);
  }
  const withDatedDescription = items.filter((item) => !item.str.startsWith("Julio   -"));
  const wrap = withDatedDescription.find((item) => item.str === "por servicio");
  const fallback = parsePdf(withDatedDescription.map((item) =>
    item === wrap ? { ...item, str: item.str + " 01/07/2026" } : item,
  ));
  assert.equal(fallback.periodStart, "2026-07-01");
  assert.equal(fallback.periodEnd, "2026-09-30");
  assertExactBalance(fallback);
});

test("Global66 and dale! verify explicitly empty statements only when both balances agree", () => {
  const global66 = [
    ...pdfRow(780, [[25, "Global66"], [180, "EXTRACTO MENSUAL DE MOVIMIENTOS"]]),
    ...pdfRow(765, [[25, "Inicio de período: 01/10/2026"], [280, "Final de período: 31/10/2026"]]),
    ...pdfRow(750, [[25, "Saldo inicial:"], [450, "$10,58"]]),
    ...pdfRow(735, [[25, "Saldo final:"], [450, "$10,58"]]),
    ...pdfRow(690, [[25, "Sin movimientos registrados en el periodo"]]),
  ];
  const dale = [
    ...pdfRow(780, [[25, "dale!"], [180, "Extracto depósito electrónico"]]),
    ...pdfRow(755, [[25, "Saldo inicial:"], [450, "$0,00"]]),
    ...pdfRow(735, [[25, "Saldo final:"], [450, "$0,00"]]),
    ...pdfRow(690, [[25, "No tienes movimientos en este mes"]]),
  ];
  for (const [id, fixture] of [["global66-pdf", global66], ["dale-pdf", dale]]) {
    const parsed = parsePdf(fixture);
    assert.equal(parsed.adapterId, id);
    assert.deepEqual(parsed.rows, []);
    assert.equal(isVerifiedZeroActivity(parsed), true);
    assertExactBalance(parsed);
    assert.equal(isVerifiedZeroActivity(parsePdf(fixture.filter((item) => item.y !== 690))), false);
    const changedBalance = id === "global66-pdf" ? 942 : 2000;
    assert.equal(isVerifiedZeroActivity(parsePdf(fixture.map((item) =>
      item.y === 735 && item.x === 450 ? { ...item, str: "$20,00" } : item,
    ), "extracto.pdf", changedBalance)), false);
  }
  assert.equal(parsePdf(global66).periodEnd, "2026-10-31");
});

test("Global66 verifies zero activity with accented or unaccented period columns", () => {
  const header = pdfRow(790, [[40, "EXTRACTO MENSUAL DE MOVIMIENTOS"]]);
  const zeroActivity = pdfRow(654, [[40, "Sin movimientos registrados en el período"]]);
  const stacked = [
    ...header,
    ...pdfRow(766, [[40, "Inicio de período:"], [290, "Final de período:"]]),
    ...pdfRow(756, [[42, "01/10/2026"], [291, "31/10/2026"]]),
    ...pdfRow(731, [[40, "Saldo al inicio del período"], [290, "Saldo al final del período"]]),
    ...pdfRow(721, [[42, "$27.69"], [291, "$27.69"]]),
    ...zeroActivity,
  ];
  const inline = [
    ...header,
    ...pdfRow(766, [[40, "Inicio de periodo:"], [126, "$27.69"], [290, "Final de periodo:"]]),
    ...pdfRow(756, [[291, "$27.69"]]),
    ...zeroActivity.map((item) => ({ ...item, str: item.str.replace("período", "periodo") })),
  ];
  for (const fixture of [stacked, inline]) {
    const parsed = parsePdf(fixture);
    assert.equal(parsed.adapterId, "global66-pdf");
    assert.equal(parsed.openingBalanceMinor, 2769);
    assert.equal(parsed.closingBalanceMinor, 2769);
    assert.equal(isVerifiedZeroActivity(parsed), true);
    assertExactBalance(parsed);
  }
  assert.equal(parsePdf(stacked).periodStart, "2026-10-01");
  assert.equal(parsePdf(stacked).periodEnd, "2026-10-31");
  const differentBalances = stacked.map((item) =>
    item.y === 721 && item.x === 291 ? { ...item, str: "$28.69" } : item,
  );
  assert.equal(isVerifiedZeroActivity(parsePdf(differentBalances, "extracto.pdf", 100)), false);
  assert.equal(evaluateMathGate(parsePdf(differentBalances, "extracto.pdf", 100)).discrepancyMinor, 100);
});

function global66ExportHeader(currency, opening, closing) {
  return [
    ...pdfRow(685, [[32, "Movimientos de cuenta en " + currency]]),
    ...pdfRow(661, [[32, "Período consultado:"]]),
    ...pdfRow(645, [[32, "Desde:"], [110, "01-Sep-2026"], [300, "Hasta:"], [366, "29-Nov-2026"]]),
    ...pdfRow(603, [[32, "Disponible total:"], [450, closing]]),
    ...pdfRow(579, [[32, "Inicio de período:"], [310, "Final de período:"]]),
    ...pdfRow(565, [[32, opening], [310, closing]]),
    ...pdfRow(455, [[32, "Detalle Transacciones:"]]),
  ];
}

const global66TableHeader = pdfRow(423.4, [
  [33, "Fecha"], [120, "Descripción"], [315, "Movimiento"], [367, "Tarjeta"],
  [427, "Débito"], [485, "Abono"], [542, "Saldo"],
]);

test("logo-only Global66 EUR export joins bottom-aligned descriptions and verifies split amount columns", () => {
  const items = [
    ...global66ExportHeader("EUR", "€0.00", "€0.00"),
    ...global66TableHeader,
    ...pdfRow(403.4, [[120, "Recibido de cliente de ejemplo"]]),
    ...pdfRow(389.4, [
      [33, "2026-09-02 07:30:04", -2], [120, "internacional"], [315, "Abono", -2],
      [427, "—"], [485, "€12.00"], [542, "€12.00"],
    ]),
    ...pdfRow(375.4, [
      [33, "2026-09-05 09:01:01", -2], [120, "Conversión de divisas"], [315, "Débito", -2],
      [427, "€10.88"], [542, "€1.12"],
    ]),
    ...pdfRow(360.4, [
      [33, "2026-09-05 09:01:02", -2], [120, "Costo tipo de cambio"], [315, "Débito", -2],
      [427, "€0.12"], [542, "€1.00"],
    ]),
    ...pdfRow(345.4, [
      [33, "2026-09-05 09:01:02", -2], [120, "Comisión envío"], [315, "Débito", -2],
      [427, "€1.00"], [542, "€0.00"],
    ]),
    ...pdfRow(330.4, [[120, "Totales"], [427, "€12.00"], [485, "€12.00"], [542, "€0.00"]]),
    ...pdfRow(315.4, [[33, "2026-09-07 08:00:00"], [120, "Fuera de la tabla"], [485, "€3.00"]]),
  ];
  assert.doesNotMatch(items.map((item) => item.str).join(" "), /global66/i);
  const parsed = parsePdf(items);
  assert.deepEqual(parsePdf([...items].reverse()), parsed);
  assert.equal(parsed.adapterId, "global66-pdf");
  assert.equal(parsed.currency, "EUR");
  assert.equal(parsed.periodStart, "2026-09-01");
  assert.equal(parsed.periodEnd, "2026-11-29");
  assert.deepEqual(parsed.rows.map(({ bookingDate, description, amountMinor, rawBalanceMinor, suggestedCategorySlug }) =>
    [bookingDate, description, amountMinor, rawBalanceMinor, suggestedCategorySlug]), [
    ["2026-09-02", "Recibido de cliente de ejemplo internacional", 1200, 1200, "other_income"],
    ["2026-09-05", "Conversión de divisas", -1088, 112, "other"],
    ["2026-09-05", "Costo tipo de cambio", -12, 100, "finance_charges"],
    ["2026-09-05", "Comisión envío", -100, 0, "finance_charges"],
  ]);
  assert.deepEqual(parsed.warnings, []);
  assertExactBalance(parsed);
});

test("logo-only Global66 USD export verifies equal balances and an explicit no-movements marker", () => {
  const items = [
    ...global66ExportHeader("USD", "$27.69", "$27.69"),
    ...pdfRow(420.4, [[33, "Sin movimientos registrados en el periodo"]]),
  ];
  assert.doesNotMatch(items.map((item) => item.str).join(" "), /global66/i);
  const statement = parsePdf(items);
  assert.equal(statement.adapterId, "global66-pdf");
  assert.equal(statement.currency, "USD");
  assert.equal(statement.openingBalanceMinor, 2769);
  assert.equal(statement.closingBalanceMinor, 2769);
  assert.equal(statement.periodEnd, "2026-11-29");
  assert.equal(isVerifiedZeroActivity(statement), true);
  assertExactBalance(statement);
});

test("Global66 monthly statement identifies COP from its deposit number and imports movements", () => {
  const statement = parsePdf([
    ...global66ExportHeader("COP", "$0.00", "$15.900").filter((item) => item.y !== 685 && item.y !== 661),
    ...pdfRow(685, [[32, "EXTRACTO MENSUAL DE MOVIMIENTOS"]]),
    ...pdfRow(661, [[32, "Período Facturado:"], [310, "Número de Depósito: 0000"]]),
    ...global66TableHeader,
    ...pdfRow(403.4, [[33, "2026-09-15 10:11:12", -2], [120, "Conversión de divisas"], [315, "Abono", -2], [485, "$15.900"], [542, "$15.900"]]),
  ]);
  assert.equal(statement.adapterId, "global66-pdf");
  assert.equal(statement.currency, "COP");
  assert.deepEqual(statement.rows.map((row) => [row.amountMinor, row.suggestedCategorySlug]), [[1590000, "other_income"]]);
  assertExactBalance(statement);
});

test("split debit and credit mappings produce the same integer amounts in generic PDF and CSV", () => {
  const text = [
    "Fecha;Descripción;Débito;Abono;Saldo",
    "2026-11-01;Transferencia;;€12,34;€12,34",
    "2026-11-02;Retiro;€10,00;;€2,34",
  ].join("\n");
  const csv = contract(parseStatementWithRegistry({ filename: "table.csv", format: "csv", currency: "COP", text }));
  const pdf = parsePdf([
    ...pdfRow(736, [[32, "Opening balance €0.00"]]),
    ...pdfRow(705, [[32, "Fecha"], [175, "Descripción"], [340, "Débito"], [425, "Abono"], [510, "Saldo"]]),
    ...pdfRow(682, [[32, "2026-11-01"], [175, "Transferencia"], [425, "€12.34"], [510, "€12.34"]]),
    ...pdfRow(662, [[32, "2026-11-02"], [175, "Retiro"], [340, "€10.00"], [510, "€2.34"]]),
    ...pdfRow(620, [[32, "Closing balance €2.34"]]),
  ]);
  assert.equal(inspectCsvPreview(text).delimiter, ";");
  assert.equal(pdf.adapterId, "generic-pdf");
  for (const statement of [csv, pdf]) {
    assert.equal(statement.currency, "EUR");
    assert.deepEqual(statement.rows.map((row) => row.amountMinor), [1234, -1000]);
    assert.deepEqual(statement.warnings, []);
    assertExactBalance(statement);
  }
  const brokenBalance = text.replaceAll("€12,34;€12,34", "€12,34;€12,44");
  assert.match(parseStatementWithRegistry({ filename: "table.csv", format: "csv", currency: "COP", text: brokenBalance }).warnings[0], /Running balance/);
});

test("preview and batch guard detect explicit currency independent of destination and allow an unknown currency", () => {
  const input = {
    filename: "export.csv", format: "csv", currency: "COP",
    text: "Date,Description,Amount,Currency\n2026-11-01,Deposit,12.00,USD",
  };
  const statement = contract(parseStatementWithRegistry(input));
  assert.equal(statement.currency, "USD");
  assert.equal(hasStatementCurrencyMismatch(statement, "COP"), true);
  assert.equal(hasStatementCurrencyMismatch(statement, "USD"), false);

  const unknown = contract(parseStatementWithRegistry({
    ...input, text: "Date,Description,Amount\n2026-11-01,Deposit,$12.00",
  }));
  assert.equal(unknown.currency, undefined);
  assert.equal(hasStatementCurrencyMismatch(unknown, "COP"), false);
  const payload = {
    account: { id: "checking", currency: "COP" },
    statement,
    filename: "export.csv",
    fileSha256: "0".repeat(64),
    rows: [{
      ...statement.rows[0],
      include: true,
      entryKind: "income",
      categorySlug: "other_income",
      dedupFingerprint: "1".repeat(64),
    }],
  };
  assert.throws(() => buildImportBatchPayload(payload), /Statement currency/);
  const matching = buildImportBatchPayload({ ...payload, account: { ...payload.account, currency: "USD" } });
  const ambiguous = buildImportBatchPayload({ ...payload, statement: unknown });
  assert.deepEqual(matching.entries[0].postings.map((posting) => posting.currency), ["USD", "USD"]);
  assert.deepEqual(ambiguous.entries[0].postings.map((posting) => posting.currency), ["COP", "COP"]);
});

test("dale! reads stacked balances in the left summary column despite overlapping totals", () => {
  const items = [
    ...pdfRow(780, [[25, "dale!"], [180, "Extracto depósito electrónico"]]),
    ...pdfRow(755, [[31, "Saldo inicial"], [250, "+ Total abonos $0,0"]]),
    ...pdfRow(746, [[31, "$0"], [250, "- Total débitos $0,0"]]),
    ...pdfRow(734, [[31, "Saldo final"], [250, "+ Otros abonos $0,0"]]),
    ...pdfRow(725, [[31, "$0"], [250, "- Otros débitos $0,0"]]),
    ...pdfRow(690, [[25, "No tienes movimientos en este mes"]]),
  ];
  for (const fixture of [items, items.map((item) =>
    item.x >= 250 ? { ...item, str: item.str.replace("$0,0", "$9,0") } : item,
  )]) {
    const parsed = parsePdf(fixture);
    assert.equal(parsed.adapterId, "dale-pdf");
    assert.equal(parsed.openingBalanceMinor, 0);
    assert.equal(parsed.closingBalanceMinor, 0);
    assert.equal(isVerifiedZeroActivity(parsed), true);
  }
});

test("generic PDF clusters scattered columns, supports remapping, and leaves math unverified without summary balances", () => {
  const pageTwo = [
    ...pdfRow(720, [[25, "2026-10-04"], [112, "Transferencia"], [420, "+ 30.00"], [525, "117.50"]], 2),
  ].reverse();
  const parsed = parsePdf([
    ...pdfRow(780, [[25, "Example Bank"]]),
    ...pdfRow(750, [[25, "Booking Date"], [112, "Description"], [355, "Debit"], [420, "Credit"], [525, "Running Balance"]]),
    ...pdfRow(722, [[25, "2026-10-03"], [112, "Mercado"], [151, "central"], [355, "12.50"], [528, "87.50"]]),
    ...pageTwo,
  ]);
  assert.equal(parsed.adapterId, "generic-pdf");
  assert.equal(parsed.sourceFormat, "pdf");
  assert.deepEqual(parsed.pdfTable.headers, ["Booking Date", "Description", "Debit", "Credit", "Running Balance"]);
  assert.deepEqual(parsed.rows.map((row) => [row.bookingDate, row.description, row.amountMinor, row.rawBalanceMinor]), [
    ["2026-10-03", "Mercado central", -1250, 8750],
    ["2026-10-04", "Transferencia", 3000, 11750],
  ]);
  assert.equal(evaluateMathGate(parsed).status, "unavailable");
  const remapped = applyPdfColumnMapping(parsed, { ...parsed.pdfTable.suggestedMapping, invertSign: true });
  assert.deepEqual(remapped.rows.map((row) => row.amountMinor), [1250, -3000]);
});

test("generic PDF merges only nearby descriptions in the same column and page", () => {
  const header = [[35, "Fecha"], [135, "Descripción"], [340, "Referencia"], [450, "Valor"]];
  const items = [
    ...pdfRow(780, header),
    ...pdfRow(700, [[35, "30/11/2026"], [135, "COMPRA INTL EA"], [340, "null"], [445, "-"], [450, "$\u00a029.100,00"]]),
    ...pdfRow(683.7, [[135, "*ELECTRONIC ART"]]),
    ...pdfRow(650, [[35, "30/11/2026"], [135, "ABONO INTERESES"], [340, "undefined"], [450, "$\u00a00,01"]]),
    ...pdfRow(634, [[340, "REFERENCE ONLY"]]),
    ...pdfRow(628, [[135, "Ignore text after the reference line"]]),
    ...pdfRow(780, header, 2),
    ...pdfRow(700, [[35, "01/12/2026"], [135, "COMPRA INTL"], [340, "null"], [450, "-$\u00a012.345,67"]], 2),
    ...pdfRow(683.7, [[135, "STEAMGAMES.COM 425"]], 2),
    ...pdfRow(674, [[135, "Beyond the continuation distance"]], 2),
    ...pdfRow(690, [[135, "Text on another page"]], 3),
  ];
  const statement = parsePdf(items.slice().reverse());
  assert.equal(statement.adapterId, "generic-pdf");
  assert.deepEqual(statement.rows.map(({ bookingDate, description, amountMinor }) => [bookingDate, description, amountMinor]), [
    ["2026-11-30", "COMPRA INTL EA *ELECTRONIC ART", -2910000],
    ["2026-11-30", "ABONO INTERESES", 1],
    ["2026-12-01", "COMPRA INTL STEAMGAMES.COM 425", -1234567],
  ]);
  assert.ok(statement.pdfTable.cells.flat().every((cell) => !/^(?:null|undefined)$/i.test(cell)));
  assert.equal(evaluateMathGate(statement).sumDeltaMinor, -4144566);
});

test("generic PDF recovers a recognized bank's redesigned table and reads independent balances", () => {
  const parsed = parsePdf([
    ...pdfRow(780, [[25, "Lulo Bank"]]),
    ...pdfRow(750, [[25, "Opening balance $100.00"]]),
    ...pdfRow(720, [[25, "AB-47 2026-11-02 Deposit + $10.00"]]),
    ...pdfRow(703, [[25, "AB-48 2026-11-07 A longer purchase description - $2.30"]]),
    ...pdfRow(686, [[25, "Closing balance $107.70"]]),
  ]);
  assert.equal(parsed.adapterId, "generic-pdf");
  assert.deepEqual(parsed.rows.map((row) => [row.description, row.amountMinor]), [
    ["Deposit", 1000],
    ["A longer purchase description", -230],
  ]);
  assertExactBalance(parsed);
  assert.equal(parsePdf(pdfRow(700, [[20, "30/11/2026 Página 2"]])).adapterId, "unknown");
});

test("opening-balance warning uses period end and falls back to the latest booking date", () => {
  const statement = {
    periodEnd: "2026-10-31",
    rows: [{ bookingDate: "2026-10-10" }, { bookingDate: "2026-10-01" }],
  };
  assert.equal(statementPredatesOpeningBalance(statement, "2026-11-01"), true);
  assert.equal(statementPredatesOpeningBalance(statement, "2026-10-31"), false);
  assert.equal(statementPredatesOpeningBalance({ ...statement, periodEnd: null }, "2026-10-11"), true);
  assert.equal(statementPredatesOpeningBalance({ ...statement, periodEnd: null }, "2026-10-10"), false);
});

test("Math Gate adds exact minor units across large intermediate totals and rejects out-of-range results", () => {
  const max = Number.MAX_SAFE_INTEGER;
  const statement = {
    openingBalanceMinor: 0,
    closingBalanceMinor: 2,
    rows: [max, 2, -max].map((amountMinor) => ({ amountMinor })),
  };
  assertExactBalance(statement);
  assert.throws(() => evaluateMathGate({ ...statement, rows: statement.rows.slice(0, 2) }), RangeError);
});

test("PDF line grouping joins font runs by their gaps and preserves raw items on each page", () => {
  const first = pdfRow(648.91, [
    [393.2, "Fecha Facturaci", 0, 47.5], [442.4, "ó", 0, 5], [447.5, "n", 0, 4], [489.3, " Fecha límite ", 0, 49],
  ]);
  const second = pdfRow(648.91, [
    [40, "Cr", 0, 8], [40.3, "é", 0, 4], [44.4, "dito", 0, 14], [59.9, "total", 0, 15],
  ], 2);
  const lines = groupPdfItemsByLine([...second].reverse().concat([...first].reverse()));
  assert.equal(lines[0].text, "Fecha Facturación Fecha límite");
  assert.equal(lines[1].text, "Crédito total");
  assert.deepEqual(lines[0].items, first);
  assert.deepEqual(lines[1].items, second);
  assert.equal(lines[0].items.at(-1).str, " Fecha límite ");
});

function bogotaCardSummary(values) {
  const [opening, credits, purchases, advances, interest, lateInterest, other, closing] = values;
  return [
    ...pdfRow(754, [[40, "Extracto Tarjeta Cr"], [154, "é"], [162, "dito"]]),
    ...pdfRow(648.91, [[393.2, "Fecha Facturaci", 0, 47], [440.2, "ó", 0, 4], [444.3, "n", 0, 5],
      [489.3, "FECHA L", 0, 29.1], [518.4, "Í", 0, 3.3], [521.7, "MITE DE PAGO", 0, 45]]),
    ...pdfRow(642.51, [[25.5, "DIRECCIÓN DE EJEMPLO"], [309.8, "0261"]]),
    ...pdfRow(636.15, [[406.3, "31/10/2026", 0, 36], [508.4, "23/11/2026", 0, 36]]),
    ...pdfRow(374, [[42, "PAGO MÍNIMO"], [229, "PAGO TOTAL"]]),
    ...pdfRow(360, [[42, "Saldo Anterior"], [143, "100"], [230, "Saldo Anterior"], [470, opening]]),
    ...pdfRow(346, [[230, "- Pagos y Cr", 0, 42.7], [272.7, "é", 0, 4], [276.8, "ditos", 0, 15], [470, credits]]),
    ...pdfRow(332, [[230, "+ Compras"], [470, purchases]]),
    ...pdfRow(318, [[230, "+ Avances"], [470, advances]]),
    ...pdfRow(305, [[40, "Intereses Corrientes (2)"], [150, "1"], [230, "+ Intereses Corrientes (2)"], [470, interest]]),
    ...pdfRow(292, [[230, "+ Intereses de Mora (2)"], [470, lateInterest]]),
    ...pdfRow(279, [[230, "+ Otros cargos y d", 0, 58], [288, "é", 0, 4], [292.1, "bitos (3)", 0, 23], [470, other]]),
    ...pdfRow(266, [[42, "= Pago Mínimo"], [143, "100"], [230, "= Pago Total"], [470, closing]]),
  ];
}

function bogotaCardHeader(y, page) {
  return [
    ...pdfRow(y, [[31, "Utilizaciones del Periodo"]], page),
    ...pdfRow(y - 15, [[31, "Comprobante"], [75, "Descripción"], [206, "Fecha Transacción"], [266, "Fecha Proceso"],
      [330, "Plazo Original"], [370, "Valor Original"], [415, "Tasa Original E.A."], [454, "Valor Cuota Mes"],
      [511, "Cuotas Pendientes"], [554, "Saldo Pendiente"]], page),
  ];
}

function bogotaCardMovement(y, page, receipt, description, purchased, processed, term, original, monthly, remaining, balance) {
  return pdfRow(y, [[31, receipt, 0, 25], [page === 3 ? 94 : 65, description, 0, 117],
    [page === 3 ? 214 : 192, purchased, 0, 39], [page === 3 ? 252 : 233, processed, 0, 38], [305, term, 0, 8],
    [349, original, 0, 28], [403, "28.559", 0, 22], [450, monthly, 0, 28],
    [507, remaining, 0, 8], [553, balance, 0, 28]], page);
}

test("Banco de Bogotá Mastercard CCA uses the total column and skips historical installments and legal pages", () => {
  const summary = bogotaCardSummary(["1,723,868", "520,004", "510,996", "0", "43,529", "0", "4,900", "1,763,289"]);
  const purchases = ["49,900", "22,450", "10,000", "15,000", "2,400", "3,250", "5,496", "2,500"];
  const movements = [
    ...bogotaCardHeader(230, 1),
    ...bogotaCardMovement(188, 1, "00001", "Compra histórica", "06/08/2026", "06/08/2026", "36", "1,000,000", "27,778", "33", "910,000"),
    ...bogotaCardMovement(174, 1, "00002", "Compra nueva a 36 cuotas", "29/09/2026", "01/10/2026", "36", "400,000", "11,111", "35", "388,889"),
    ...bogotaCardMovement(160, 1, "00003", "Compra del ciclo anterior", "30/09/2026", "30/09/2026", "1", "100", "100", "0", "0"),
    ...purchases.flatMap((amount, index) => bogotaCardMovement(146 - 8.5 * index, 1, String(1000 + index),
      "Compra local " + (index + 1), "10/10/2026", "11/10/2026", "01", amount, amount, "00", "0")),
    ...bogotaCardMovement(78, 1, "00005", "PAGO T.CREDITO POR CANAL DIGITAL", "15/10/2026", "16/10/2026", "00", "500,000", "0", "00", "0"),
    ...bogotaCardMovement(69.5, 1, "00006", "CASHBACK CUMPLEANOS", "20/10/2026", "20/10/2026", "00", "20,004", "0", "00", "0"),
    ...pdfRow(751, [[8, "488554 4-5"], [64, "Términos de la tarjeta y condiciones legales"]], 2),
    ...pdfRow(760, [[40, "Página 2 de 2"]], 3),
    ...bogotaCardHeader(699, 3),
    ...bogotaCardMovement(650, 3, "00007", "SEG DEUD CLASICA", "31/10/2026", "31/10/2026", "0", "4,900", "4,900", "0", "0"),
    ...pdfRow(630, [[40, "FIN MOVIMIENTOS"]], 3),
    ...bogotaCardMovement(610, 3, "00008", "Texto fuera del extracto", "31/10/2026", "31/10/2026", "1", "20", "20", "0", "0"),
  ];
  const parsed = parsePdf([...summary, ...movements]);
  assert.equal(parsed.adapterId, "bogota-card-pdf");
  assert.equal(parsed.expectedAccountType, "liability_credit_card");
  assert.equal(parsed.periodStart, "2026-10-01");
  assert.equal(parsed.periodEnd, "2026-10-31");
  assert.equal(parsed.paymentDueDate, "2026-11-23");
  assert.equal(parsed.openingBalanceMinor, -172386800);
  assert.equal(parsed.closingBalanceMinor, -176328900);
  assert.equal(parsed.rows.length, 13);
  assert.deepEqual(parsed.rows.map((row) => [row.bookingDate, row.description, row.amountMinor, row.suggestedKind]), [
    ["2026-10-01", "Compra nueva a 36 cuotas", -40000000, "expense"],
    ...purchases.map((amount, index) => ["2026-10-11", "Compra local " + (index + 1), -Number(amount.replaceAll(",", "")) * 100, "expense"]),
    ["2026-10-16", "PAGO T.CREDITO POR CANAL DIGITAL", 50000000, "card_payment"],
    ["2026-10-20", "CASHBACK CUMPLEANOS", 2000400, "income"],
    ["2026-10-31", "SEG DEUD CLASICA", -490000, "fee_or_tax"],
    ["2026-10-31", "Intereses corrientes", -4352900, "fee_or_tax"],
  ]);
  assert.deepEqual(parsed.warnings, []);
  assertExactBalance(parsed);

  const withLateInterest = parsePdf([
    ...bogotaCardSummary(["1,723,868", "520,004", "510,996", "0", "43,529", "37", "4,900", "1,763,326"]),
    ...movements,
  ]);
  assert.equal(withLateInterest.rows.at(-1).description, "Intereses de mora");
  assert.equal(withLateInterest.rows.at(-1).amountMinor, -3700);
  assertExactBalance(withLateInterest);
});

test("Banco de Bogotá Visa CCA books the full original amount of a new 48-installment advance", () => {
  const parsed = parsePdf([
    ...bogotaCardSummary(["1,745,957", "77,820", "9,800", "10,000", "33,042", "0", "12,000", "1,732,979"]),
    ...pdfRow(743, [[40, "bancodebogota"]]),
    ...bogotaCardHeader(230, 1),
    ...bogotaCardMovement(188, 1, "01001", "REFINANCIAR DEUDA", "20/08/2026", "04/09/2026", "36", "1,130,000", "31,388", "34", "1,062,000"),
    ...bogotaCardMovement(174, 1, "       0", "PAGO T.CREDITO POR CANAL DIGITAL", "08/10/2026", "09/10/2026", "00", "-77,820", "0", "00", "0"),
    ...bogotaCardMovement(160, 1, "01003", "COMISION AVANCE BANCA MOVIL", "12/10/2026", "12/10/2026", "0", "7,100", "7,100", "0", "0"),
    ...bogotaCardMovement(146, 1, "01004", "AVANCE TRANSFERENCIA A", "12/10/2026", "12/10/2026", "48", "10,000", "208", "47", "9,792"),
    ...bogotaCardHeader(700, 2),
    ...bogotaCardMovement(650, 2, "01005", "OXXO SALITRE", "16/10/2026", "17/10/2026", "1", "9,800", "9,800", "0", "0"),
    ...bogotaCardMovement(634, 2, "01006", "SEG DEUD CLASICA", "31/10/2026", "31/10/2026", "0", "4,900", "4,900", "0", "0"),
    ...pdfRow(612, [[41, "FIN MOVIMIENTOS"]], 2),
  ]);
  assert.equal(parsed.adapterId, "bogota-card-pdf");
  assert.equal(parsed.rows.length, 6);
  assert.deepEqual(parsed.rows.map((row) => [row.description, row.amountMinor, row.suggestedCategorySlug]), [
    ["PAGO T.CREDITO POR CANAL DIGITAL", 7782000, "card_payment"],
    ["COMISION AVANCE BANCA MOVIL", -710000, "finance_charges"],
    ["AVANCE TRANSFERENCIA A", -1000000, "other"],
    ["OXXO SALITRE", -980000, "other"],
    ["SEG DEUD CLASICA", -490000, "finance_charges"],
    ["Intereses corrientes", -3304200, "finance_charges"],
  ]);
  assertExactBalance(parsed);
});

test("GuamaCard finds vertically centered descriptions, accepts settlement lag, and preserves unavailable opening debt", () => {
  const parsed = parsePdf([
    ...pdfRow(755, [[40, "Resumen del periodo"]]),
    ...pdfRow(585.27, [[55, "Dirección"], [239, "Tarjetas"], [399, "Periodo Facturado"]]),
    ...pdfRow(564.27, [[55, "DIRECCIÓN DE EJEMPLO"], [239, "**** 0000"], [399, "20 oct, 2026 - 20 nov, 2026"]]),
    ...pdfRow(708, [[40, "Deuda del mes"], [230, "$282.671"]]),
    ...pdfRow(685, [[40, "Deuda de próximos meses"], [230, "$595.708"]]),
    ...pdfRow(264.40, [[41, "Deuda Total"], [291.2, "$878.379", -0.5]]),
    ...pdfRow(315, [[41, "Pago Mínimo"], [248, "$39.500"]]),
    ...pdfRow(308, [[41, "Intereses corrientes"], [248, "$13.067"]]),
    ...pdfRow(610, [[33, "Fecha"], [85, "Descripción"], [165, "Valor"], [231, "Cuotas"], [275, "Valor Cuota"],
      [290, "Intereses"], [320, "Tasa M.V."], [400, "Pago Mínimo"], [470, "Deuda Total"]], 2),
    ...pdfRow(584, [[33, "15 ago 2026"], [85, "Avance de", 5.5], [86, "efectivo", -5.4], [165, "$200.000"], [231, "12"], [275, "$15.000"]], 2),
    ...pdfRow(564, [[33, "22 jun 2026"], [85, "WOMPI*InfinityStore"], [165, "$500.000"], [231, "24"], [275, "$25.000"]], 2),
    ...pdfRow(550.4, [[33, "19 oct 2026"], [85, "RAPPI", 5.5], [86, "COLOMBIA*DL", -5.4], [165, "$293.204"], [231, "1"], [275, "$293.204"]], 2),
    ...pdfRow(521, [[33, "23 oct 2026"], [85, "Pago PSE"], [165, "$300.000"], [275, "$0"]], 2),
    ...pdfRow(494, [[33, "20 nov 2026"], [85, "Cuota de manejo"], [165, "$15.900"], [275, "$15.900"]], 2),
    ...Array.from({ length: 7 }, (_, index) =>
      pdfRow(475 - 20 * index, [[33, index < 4 ? "8 nov 2026" : "30 oct 2026"],
        [85, "Compra de ejemplo " + (index + 1)], [165, "$47.450"], [231, "1"], [275, "$47.450"]], 2),
    ).flat(),
  ]);
  assert.equal(parsed.adapterId, "guama-card-pdf");
  assert.equal(parsed.adapterLabel, "GuamaCard (PDF)");
  assert.equal(parsed.periodStart, "2026-10-20");
  assert.equal(parsed.periodEnd, "2026-11-20");
  assert.equal(parsed.rows.length, 11);
  assert.equal(parsed.openingBalanceMinor, null);
  assert.equal(parsed.closingBalanceMinor, -87837900);
  assert.deepEqual(parsed.rows.map((row) => [row.description, row.bookingDate, row.amountMinor, row.suggestedKind]), [
    ["RAPPI COLOMBIA*DL", "2026-10-19", -29320400, "expense"],
    ["Pago PSE", "2026-10-23", 30000000, "card_payment"],
    ["Cuota de manejo", "2026-11-20", -1590000, "fee_or_tax"],
    ...Array.from({ length: 7 }, (_, index) =>
      ["Compra de ejemplo " + (index + 1), index < 4 ? "2026-11-08" : "2026-10-30", -4745000, "expense"],
    ),
    ["Intereses corrientes", "2026-11-20", -1306700, "fee_or_tax"],
  ]);
  assert.equal(evaluateMathGate(parsed).status, "unavailable");
});

test("Banco de Bogotá Libre Destino skips address rows to date the balanced principal payment", () => {
  const items = [
    ...pdfRow(750, [[40, "Extracto Libre Destino"], [345, "Nro. 2026112111LI"]]),
    ...pdfRow(649.89, [[317.8, "FECHA LÍMITE DE PAGO   VALOR CUOTA   FECHA DE CORTE", 0, 250]]),
    ...pdfRow(645.19, [[42.5, "DIRECCIÓN DE EJEMPLO"]]),
    ...pdfRow(640.75, [[342.8, "16/12/2026"], [426.1, "$631,748.00"], [510.1, "21/11/2026"]]),
    ...pdfRow(517, [[40, "DETALLE DE PAGO ANTERIOR (1)"], [365, "DETALLE PAGO A REALIZAR (2)"]]),
    ...pdfRow(501, [[40, "Saldo a Capital Anterior"], [270, "$10,024,693.59"], [365, "Saldo a Capital Anterior"], [535, "$99.12"]]),
    ...pdfRow(487, [[40, "Pago Anterior"], [270, "$631,748.00"], [365, "Pago a Realizar"], [535, "$99.13"]]),
    ...pdfRow(473, [[40, "Abono a Capital"], [270, "$427,833.73"], [365, "Abono a Capital"], [535, "$99.14"]]),
    ...pdfRow(459, [[40, "Intereses Corrientes"], [270, "$194,295.27"], [365, "Intereses Corrientes"], [535, "$99.15"]]),
    ...pdfRow(445, [[40, "Intereses de Mora"], [270, "$0.00"], [365, "Intereses de Mora"], [535, "$99.16"]]),
    ...pdfRow(431, [[40, "Otros Cargos"], [270, "$9,619.00"], [365, "Otros Cargos"], [535, "$99.17"]]),
    ...pdfRow(417, [[40, "Saldo a Capital"], [270, "$9,596,859.86"], [365, "Saldo a Capital"], [535, "$99.18"]]),
    ...pdfRow(395, [[42, "DESCRIPCIÓN OTROS CARGOS"]]),
    ...pdfRow(383, [[42, "IVA MENSUAL"], [275, "38.00"], [376, "Proyección"], [535, "99.00"]]),
    ...pdfRow(371, [[42, "MENSUAL PAPELERIA"], [275, "200.00"]]),
    ...pdfRow(360, [[42, "SEG VIDA VARIOS"], [275, "9,381.00"]]),
    ...pdfRow(710, [[42, "Pago Anterior $2,100,000.00"]], 2),
  ];
  const parsed = parsePdf(items.filter((item) => !item.str.startsWith("Nro.")));
  assert.equal(parsed.adapterId, "bogota-loan-pdf");
  const byNumber = parsePdf(items.filter((item) => item.x !== 510.1));
  assert.equal(byNumber.rows[0].bookingDate, "2026-11-21");
  assertExactBalance(byNumber);
  assert.equal(parsed.expectedAccountType, "liability_loan");
  assert.equal(parsed.openingBalanceMinor, -1002469359);
  assert.equal(parsed.closingBalanceMinor, -959685986);
  assert.deepEqual(parsed.rows.map((row) => [row.description, row.bookingDate, row.amountMinor]), [
    ["Abono a capital", "2026-11-21", 42783373],
  ]);
  assert.deepEqual(parsed.loanPayment, {
    paidMinor: 63174800,
    principalMinor: 42783373,
    currentInterestMinor: 19429527,
    lateInterestMinor: 0,
    otherChargesMinor: 961900,
    charges: [
      { description: "IVA MENSUAL", amountMinor: 3800 },
      { description: "MENSUAL PAPELERIA", amountMinor: 20000 },
      { description: "SEG VIDA VARIOS", amountMinor: 938100 },
    ],
  });
  assertExactBalance(parsed);

  const request = {
    account: { id: "loan", account_type: "liability_loan", currency: "COP" },
    statement: parsed,
    filename: "loan.pdf",
    fileSha256: "a".repeat(64),
    rows: [{
      ...parsed.rows[0],
      entryKind: "transfer",
      categorySlug: "transfer",
      counterpartyAccountId: "cash",
      dedupFingerprint: "b".repeat(64),
      include: true,
    }],
  };
  const payload = buildImportBatchPayload(request);
  assert.deepEqual(payload.entries[0].postings, [
    { account_id: "loan", currency: "COP", amount_minor: 42783373 },
    { account_id: "cash", currency: "COP", amount_minor: -63174800 },
    { system_account_name: "Expense:FinanceCharges", currency: "COP", amount_minor: 20391427 },
  ]);
  assert.equal(payload.entries[0].postings.reduce((total, leg) => total + BigInt(leg.amount_minor), 0n), 0n);
  assert.throws(() => buildImportBatchPayload({ ...request, account: { ...request.account, account_type: "asset_bank" } }));
  assert.throws(() => buildImportBatchPayload({
    ...request, rows: [{ ...request.rows[0], counterpartyAccountId: null }],
  }));
});

test("statement matching includes plus/minus four days, reserves exact matches and uses each provisional once", () => {
  const leg = (account_id, currency, amount_minor, is_system = false) => ({
    account_id, currency, amount_minor, is_system, account_type: is_system ? "expense" : "asset_bank",
  });
  const entry = (id, date, amount, patch = {}) => ({
    id, booking_date: date, status: "provisional", entry_kind: "expense", description: id,
    postings: [leg("cash", "COP", amount), leg("food", "COP", -amount, true)], ...patch,
  });
  const candidates = [
    entry("cop-minus-four", "2026-11-01", -150000),
    entry("cop-plus-four", "2026-11-09", 40000),
    entry("cop-plus-five", "2026-11-10", 60000),
    entry("fx-eur", "2026-11-07", -200000, { original_fx_currency: "EUR" }),
    entry("fx-usd", "2026-11-05", -100000, { original_fx_currency: "USD" }),
    entry("plain-cop", "2026-11-05", -300000),
    entry("reversed", "2026-11-05", -70000, { is_reversed: true }),
    entry("already-reconciled", "2026-11-05", -80000, { status: "reconciled" }),
  ];
  const rows = [-97001, -100000, -150000, -150000, 40000, 60000, -206000, -309000, -70000, -80000]
    .map((amountMinor) => ({ amountMinor, bookingDate: "2026-11-05" }));
  assert.deepEqual(statementMatchRange(rows), ["2026-11-01", "2026-11-09"]);
  assert.deepEqual(matchProvisionalStatementRows(rows, candidates, "cash", "COP").map((match) => match?.entryId ?? null),
    [null, "fx-usd", "cop-minus-four", null, "cop-plus-four", null, "fx-eur", null, null, null]);
  const amounts = [-206001, -194000, 200000].map((amountMinor) => ({ amountMinor, bookingDate: "2026-11-05" }));
  const settlements = matchProvisionalStatementRows(amounts, candidates, "cash", "COP");
  assert.equal(settlements[0], null);
  assert.deepEqual(settlements[1], { entryId: "fx-eur", description: "fx-eur", bookingDate: "2026-11-07", amountMinor: -200000, fx: true });
  assert.equal(settlements[2], null);
  assert.equal(matchProvisionalStatementRows(rows, candidates, "unrelated-account", "COP").every((result) => result === null), true);
});

test("cross-account warnings include four calendar days and prefer movements already posted on both accounts", () => {
  const bank = {
    account_id: "bank", currency: "COP", amount_minor: -100000, account_name: "Ahorros", account_type: "asset_bank", is_system: false,
  };
  const card = {
    account_id: "card", currency: "COP", amount_minor: 100000, account_name: "Tarjeta", account_type: "liability_credit_card", is_system: false,
  };
  const entries = [
    { id: "other", booking_date: "2026-11-05", status: "reconciled", entry_kind: "expense", postings: [bank] },
    { id: "both", booking_date: "2026-11-09", status: "reconciled", entry_kind: "card_payment", postings: [bank, card] },
  ];
  const rows = [
    { bookingDate: "2026-11-05", amountMinor: 100000, suggestedKind: "card_payment" },
    { bookingDate: "2026-11-14", amountMinor: 100000, suggestedKind: "card_payment" },
    { bookingDate: "2026-11-05", amountMinor: 100001, suggestedKind: "card_payment" },
    { bookingDate: "2026-11-05", amountMinor: 100000, suggestedKind: "fee_or_tax" },
  ];
  const matches = detectInternalTransferMatches(rows, entries, "card", "COP", true);
  assert.equal(matches[0]?.matchedEntryId, "both");
  assert.equal(matches[0]?.recordedTogether, true);
  assert.deepEqual(matches.slice(1), [null, null, null]);
  assert.equal(detectInternalTransferMatches(rows, entries, "loan", "COP", true)[0]?.suggestedKind, "card_payment");
});

test("Nu and Lulo PDFs mentioning Nequi transfers are never hijacked by nequiPdfAdapter", () => {
  const nuWithNequi = [
    ...pdfRow(780, [[25, "Cuenta Nu"], [350, "Noviembre 2026"]]),
    ...pdfRow(766, [[25, "Periodo: 01 de noviembre de 2026 al 30 de noviembre de 2026"]]),
    ...pdfRow(751, [[25, "Tu dinero al inicio del mes"], [450, "$100.000,00"]]),
    ...pdfRow(720, [[25, "Tu dinero al final del mes"], [450, "$50.000,00"]]),
    ...pdfRow(690, [[25, "10 nov."], [120, "Transferencia a Nequi"], [450, "- $50.000,00"]]),
  ];
  const parsedNu = parsePdf(nuWithNequi, "cuenta-nu-nov.pdf");
  assert.equal(parsedNu.adapterId, "nu-pdf");
  assert.equal(parsedNu.expectedAccountType, undefined);
  assert.equal(nequiPdfAdapter.detect({ filename: "cuenta-nu-nov.pdf", format: "pdf", currency: "COP", pdfItems: nuWithNequi }), false);

  const luloWithNequi = [
    ...pdfRow(780, [[40, "Lulo Bank S.A. - Extracto"]]),
    ...pdfRow(750, [[40, "Saldo anterior"], [420, "$200.000,00"]]),
    ...pdfRow(710, [[40, "2026-11-12"], [110, "Envio a Nequi"], [420, "-$40.000,00"]]),
    ...pdfRow(650, [[40, "Saldo final"], [420, "$160.000,00"]]),
  ];
  const parsedLulo = parsePdf(luloWithNequi, "lulo-nov.pdf");
  assert.equal(parsedLulo.adapterId, "lulo-pdf");
  assert.equal(nequiPdfAdapter.detect({ filename: "lulo-nov.pdf", format: "pdf", currency: "COP", pdfItems: luloWithNequi }), false);
});

test("buildImportBatchPayload blocks unlinked card_payment and transfer rows from falling through to Expense:Other", () => {
  const baseStatement = {
    adapterId: "generic-csv",
    adapterLabel: "CSV",
    sourceFormat: "csv",
    currency: "COP",
    periodStart: "2026-11-01",
    periodEnd: "2026-11-30",
    openingBalanceMinor: null,
    closingBalanceMinor: null,
    rows: [],
    warnings: [],
  };
  for (const entryKind of ["card_payment", "transfer"]) {
    assert.throws(() => buildImportBatchPayload({
      account: { id: "acc-1", currency: "COP", account_type: "asset_bank" },
      statement: baseStatement,
      filename: "movements.csv",
      fileSha256: "a".repeat(64),
      rows: [{
        index: 0,
        bookingDate: "2026-11-15",
        description: "Pago sin cuenta vinculada",
        amountMinor: 2500000,
        entryKind,
        categorySlug: entryKind,
        dedupFingerprint: "b".repeat(64),
        sameDayOrdinal: 1,
        counterpartyAccountId: null,
        transferMatch: null,
        include: true,
      }],
    }), /counterparty account/i);
  }
});

test("rappiCardPdfAdapter and rappiCuentaPdfAdapter satisfy the adapter registry contract", () => {
  const rappiCard = parsePdf([
    ...pdfRow(780, [[40, "Extracto de tarjeta de crédito"], [350, "RappiCard · Davivienda S.A."]]),
    ...pdfRow(755, [[40, "Número de tarjeta Física: **** 6006"]]),
    ...pdfRow(735, [[40, "Periodo facturado: Desde 21 ene 2026 Hasta 19 feb 2026"]]),
    ...pdfRow(680, [[310, "Cashback"], [470, ""]]),
    ...pdfRow(665, [[310, "Saldo anterior"], [470, "$1.589,00"]]),
    ...pdfRow(620, [[310, "Detalle pago total"]]),
    ...pdfRow(605, [[310, "Saldo periodo anterior"], [470, "$100.000,00"]]),
    ...pdfRow(590, [[310, "Consumos del mes"], [470, "$19.100,00"]]),
    ...pdfRow(575, [[310, "Intereses corrientes"], [470, "$0,00"]]),
    ...pdfRow(560, [[310, "Pago total"], [470, "$119.100,00"]]),
    ...pdfRow(510, [[35, "Detalle de transacciones"]]),
    ...pdfRow(495, [[35, "Tarjeta"], [90, "Fecha"], [155, "Descripción"], [300, "Valor transacción"], [440, "Cuotas"]]),
    ...pdfRow(475, [[35, "6006"], [90, "2026-02-03"], [155, "CAFETERIA EJEMPLO"], [300, "$19.100,00"], [440, "1 de 1"]]),
  ], "rappicard-feb-2026.pdf");
  assert.equal(rappiCard.adapterId, "rappi-card-pdf");
  assert.equal(rappiCard.accountHint, "6006");
  assertExactBalance(rappiCard);

  const rappiCuenta = parsePdf([
    ...pdfRow(780, [[40, "Extracto de tu RappiCuenta"], [350, "RappiPay Compañía de Financiamiento"]]),
    ...pdfRow(755, [[40, "Número de cuenta: 9900001234"]]),
    ...pdfRow(735, [[40, "Extracto de cuenta generado el 02 FEB 2026"]]),
    ...pdfRow(720, [[40, "Periodo: 1 ENE - 31 ENE (31 días)"]]),
    ...pdfRow(630, [[40, "TITULAR EJEMPLO"], [490, "$698.38"]]),
    ...pdfRow(627, [[315, "Saldo anterior"]]),
    ...pdfRow(537, [[315, "Saldo final"], [490, "$698.38"]]),
  ], "rappicuenta-ene-2026.pdf");
  assert.equal(rappiCuenta.adapterId, "rappicuenta-pdf");
  assert.equal(rappiCuenta.accountHint, "1234");
  assert.equal(isVerifiedZeroActivity(rappiCuenta), true);
  assertExactBalance(rappiCuenta);
});
