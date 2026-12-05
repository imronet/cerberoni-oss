import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import {
  analyzePeriodContinuity,
  buildBackfillCheatsheet,
  buildLocalAuditReport,
  classifyComplexRadarBucket,
  matchCrossAccountTransfers,
  renderAuditMarkdownReport,
  renderBackfillCheatsheetMarkdown,
  renderLayoutDumpMarkdown,
  renderLayoutsBundle,
  selectFilesForLayoutDump,
} from "../lib/treasury/audit-local.ts";

const execFileAsync = promisify(execFile);
import {
  normalizeDescriptionForAudit,
  parseRedactTerms,
  redactAuditText,
} from "../lib/treasury/audit-redactor.ts";
import { evaluateMathGate } from "../lib/treasury/reconcile.ts";

const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u2600-\u27BF\uFE0F]/u;
const MOJIBAKE_RE = /[A-Za-z\u00C0-\u017F]\?[A-Za-z\u00C0-\u017F]|\uFFFD/;

function makeParsedStatement(overrides = {}) {
  return {
    adapterId: "bancolombia-xls",
    adapterLabel: "Bancolombia (XLS)",
    sourceFormat: "xls",
    currency: "COP",
    periodStart: "2026-01-01",
    periodEnd: "2026-01-31",
    openingBalanceMinor: 1_000_000,
    closingBalanceMinor: 1_000_000,
    rows: [],
    warnings: [],
    ...overrides,
  };
}

function makeAuditedInput(fileId, statement, extra = {}) {
  const mathGate = statement ? evaluateMathGate(statement) : null;
  const status = !statement
    ? "parse_error"
    : mathGate.status === "passed"
      ? "passed_math_gate"
      : mathGate.status === "failed"
        ? "failed_math_gate"
        : "math_unverified";
  return {
    fileId,
    relativeDepth: 1,
    sourceFormat: statement?.sourceFormat ?? "pdf",
    status,
    statement,
    mathGate,
    accountHint: null,
    errorMessage: null,
    ...extra,
  };
}

test("PII redactor strips custom diacritic terms, emails, cards, and >= 6 digit IDs while preserving 03/12 and 4x1000", () => {
  const terms = parseRedactTerms("María Gómez, Pérez,  ");
  assert.deepEqual(terms, ["María Gómez", "Pérez"]);

  const raw =
    "TRANSF A MARIA GOMEZ perez@example.com CC 1098765432 TC ****4321 CUOTA 03/12 GMF 4x1000 EXITO";
  const redacted = redactAuditText(raw, terms);

  assert.equal(redacted.includes("MARIA"), false);
  assert.equal(redacted.includes("perez@example.com"), false);
  assert.equal(redacted.includes("1098765432"), false);
  assert.equal(redacted.includes("****4321"), false);
  assert.match(redacted, /\[REDACTED\]/);
  assert.match(redacted, /\[EMAIL\]/);
  assert.match(redacted, /\[NUM\]/);
  assert.match(redacted, /\[CARD\]/);
  assert.match(redacted, /03\/12/);
  assert.match(redacted, /4x1000/);
  assert.match(redacted, /EXITO/);

  const norm = normalizeDescriptionForAudit("Pago Café María Gómez 03/12 ref 99887766", terms);
  assert.equal(norm, "pago cafe [REDACTED] 03/12 ref [NUM]");
});

test("Cross-account transfer matcher links <= 4 days, ignores 5 days, separates 1:1 vs ambiguous, and skips same slot", () => {
  const rows = [
    // Unambiguous 1:1 within 2 days
    {
      rowId: "f1:0",
      fileId: "file_001.pdf",
      accountSlot: "Bancolombia-Ahorros#1",
      adapterId: "bancolombia-pdf",
      currency: "COP",
      bookingDate: "2026-01-10",
      amountMinor: -500_000,
      normDesc: "transf a nu",
    },
    {
      rowId: "f2:0",
      fileId: "file_002.pdf",
      accountSlot: "Nu-Cuenta#1",
      adapterId: "nu-pdf",
      currency: "COP",
      bookingDate: "2026-01-12",
      amountMinor: 500_000,
      normDesc: "recibido bancolombia",
    },
    // Same account slot -> must NEVER match
    {
      rowId: "f1:1",
      fileId: "file_001.pdf",
      accountSlot: "Bancolombia-Ahorros#1",
      adapterId: "bancolombia-pdf",
      currency: "COP",
      bookingDate: "2026-01-15",
      amountMinor: -250_000,
      normDesc: "ajuste salida",
    },
    {
      rowId: "f1:2",
      fileId: "file_001.pdf",
      accountSlot: "Bancolombia-Ahorros#1",
      adapterId: "bancolombia-pdf",
      currency: "COP",
      bookingDate: "2026-01-15",
      amountMinor: 250_000,
      normDesc: "ajuste entrada",
    },
    // 5 days apart -> must NOT match
    {
      rowId: "f1:3",
      fileId: "file_001.pdf",
      accountSlot: "Bancolombia-Ahorros#1",
      adapterId: "bancolombia-pdf",
      currency: "COP",
      bookingDate: "2026-01-01",
      amountMinor: -333_000,
      normDesc: "transf tardia",
    },
    {
      rowId: "f2:1",
      fileId: "file_002.pdf",
      accountSlot: "Nu-Cuenta#1",
      adapterId: "nu-pdf",
      currency: "COP",
      bookingDate: "2026-01-06",
      amountMinor: 333_000,
      normDesc: "ingreso tardio",
    },
    // Ambiguous multi-match (1 outflow matches 2 inflows on different slot)
    {
      rowId: "f1:4",
      fileId: "file_001.pdf",
      accountSlot: "Bancolombia-Ahorros#1",
      adapterId: "bancolombia-pdf",
      currency: "COP",
      bookingDate: "2026-01-20",
      amountMinor: -100_000,
      normDesc: "pago nu tc",
    },
    {
      rowId: "f3:0",
      fileId: "file_003.pdf",
      accountSlot: "Nu-TC#1",
      adapterId: "nu-pdf",
      currency: "COP",
      bookingDate: "2026-01-20",
      amountMinor: 100_000,
      normDesc: "abono tarjeta",
    },
    {
      rowId: "f3:1",
      fileId: "file_003.pdf",
      accountSlot: "Nu-TC#1",
      adapterId: "nu-pdf",
      currency: "COP",
      bookingDate: "2026-01-21",
      amountMinor: 100_000,
      normDesc: "abono tarjeta",
    },
  ];

  const { pairs } = matchCrossAccountTransfers(rows, 4);
  assert.equal(pairs.length, 3);

  const unambiguous = pairs.filter((p) => p.classification === "unambiguous_1to1");
  const ambiguous = pairs.filter((p) => p.classification === "ambiguous_multi_match");
  assert.equal(unambiguous.length, 1);
  assert.equal(unambiguous[0].dayLag, 2);
  assert.equal(unambiguous[0].outflow.accountSlot, "Bancolombia-Ahorros#1");
  assert.equal(unambiguous[0].inflow.accountSlot, "Nu-Cuenta#1");
  assert.equal(ambiguous.length, 2);
});

test("Complex-case radar classifies advances, refinancing/rediferidos, installments, and GMF/interest", () => {
  assert.equal(classifyComplexRadarBucket("avance cajero red"), "cash_advance");
  assert.equal(classifyComplexRadarBucket("rediferido saldo anterior"), "refinancing_restructuring");
  assert.equal(classifyComplexRadarBucket("compra de cartera"), "refinancing_restructuring");
  assert.equal(classifyComplexRadarBucket("cuota 03/12 tienda"), "installments");
  assert.equal(classifyComplexRadarBucket("impuesto gmf 4x1000"), "interest_fees_insurance_tax");
  assert.equal(classifyComplexRadarBucket("intereses corrientes"), "interest_fees_insurance_tax");
  assert.equal(classifyComplexRadarBucket("cuota de manejo"), "interest_fees_insurance_tax");
  assert.equal(classifyComplexRadarBucket("compra trm usd"), "fx_conversion");
  assert.equal(classifyComplexRadarBucket("supermercado d1"), null);
});

test("Period continuity checker detects overlaps, missing months, balance breaks, and handles missing opening gracefully", () => {
  const cleanChain = [
    makeAuditedInput(
      "file_001.xls",
      makeParsedStatement({
        periodStart: "2026-01-01",
        periodEnd: "2026-01-31",
        openingBalanceMinor: 100_000,
        closingBalanceMinor: 150_000,
        rows: [{ bookingDate: "2026-01-10", description: "Nomina", amountMinor: 50_000 }],
      }),
    ),
    makeAuditedInput(
      "file_002.xls",
      makeParsedStatement({
        periodStart: "2026-02-01",
        periodEnd: "2026-02-28",
        openingBalanceMinor: 150_000,
        closingBalanceMinor: 120_000,
        rows: [{ bookingDate: "2026-02-05", description: "Cafe", amountMinor: -30_000 }],
      }),
    ),
  ];

  const cleanReport = buildLocalAuditReport(cleanChain);
  assert.equal(cleanReport.periodContinuity.length, 1);
  assert.equal(cleanReport.periodContinuity[0].clean, true);
  assert.equal(cleanReport.periodContinuity[0].overlaps.length, 0);
  assert.equal(cleanReport.periodContinuity[0].missingMonths.length, 0);
  assert.equal(cleanReport.periodContinuity[0].balanceIssues.length, 0);

  // Broken chain: overlap + missing month (2026-02) + balance break + opening_unavailable
  const brokenChain = [
    makeAuditedInput(
      "file_010.pdf",
      makeParsedStatement({
        adapterId: "guama-card-pdf",
        adapterLabel: "GuamaCard (PDF)",
        sourceFormat: "pdf",
        expectedAccountType: "liability_credit_card",
        periodStart: "2026-01-01",
        periodEnd: "2026-01-31",
        openingBalanceMinor: null,
        closingBalanceMinor: -500_000,
      }),
    ),
    makeAuditedInput(
      "file_011.pdf",
      makeParsedStatement({
        adapterId: "guama-card-pdf",
        adapterLabel: "GuamaCard (PDF)",
        sourceFormat: "pdf",
        expectedAccountType: "liability_credit_card",
        periodStart: "2026-01-15",
        periodEnd: "2026-02-05",
        openingBalanceMinor: null,
        closingBalanceMinor: -600_000,
      }),
    ),
    makeAuditedInput(
      "file_012.pdf",
      makeParsedStatement({
        adapterId: "guama-card-pdf",
        adapterLabel: "GuamaCard (PDF)",
        sourceFormat: "pdf",
        expectedAccountType: "liability_credit_card",
        periodStart: "2026-03-01",
        periodEnd: "2026-03-31",
        openingBalanceMinor: -550_000,
        closingBalanceMinor: -550_000,
      }),
    ),
  ];

  const brokenReport = buildLocalAuditReport(brokenChain);
  const slot = brokenReport.periodContinuity[0];
  assert.equal(slot.clean, false);
  assert.equal(slot.overlaps.length, 1);
  assert.equal(slot.overlaps[0].prevFileId, "file_010.pdf");
  assert.equal(slot.overlaps[0].currFileId, "file_011.pdf");
  assert.equal(slot.periodGaps.length, 1);
  assert.equal(slot.balanceIssues.length, 1);
  assert.equal(slot.balanceIssues[0].kind, "balance_break");
  assert.equal(slot.balanceIssues[0].deltaMinor, 50_000);

  // Check missing month + opening_unavailable explicitly
  const continuity = analyzePeriodContinuity([
    {
      fileId: "file_020.pdf",
      relativeDepth: 1,
      sourceFormat: "pdf",
      adapterId: "guama-card-pdf",
      adapterLabel: "GuamaCard (PDF)",
      accountSlot: "GuamaCard#1",
      status: "math_unverified",
      currency: "COP",
      periodStart: "2026-01-01",
      periodEnd: "2026-01-31",
      rowCount: 1,
      openingBalanceMinor: null,
      closingBalanceMinor: -200_000,
      sumDeltaMinor: -200_000,
      discrepancyMinor: 0,
      warnings: [],
      errorMessage: null,
    },
    {
      fileId: "file_021.pdf",
      relativeDepth: 1,
      sourceFormat: "pdf",
      adapterId: "guama-card-pdf",
      adapterLabel: "GuamaCard (PDF)",
      accountSlot: "GuamaCard#1",
      status: "math_unverified",
      currency: "COP",
      periodStart: "2026-03-01",
      periodEnd: "2026-03-31",
      rowCount: 1,
      openingBalanceMinor: null,
      closingBalanceMinor: -300_000,
      sumDeltaMinor: -100_000,
      discrepancyMinor: 0,
      warnings: [],
      errorMessage: null,
    },
  ]);
  assert.deepEqual(continuity[0].missingMonths, ["2026-02"]);
  assert.equal(continuity[0].balanceIssues[0].kind, "opening_unavailable");
});

test("Markdown report renderer produces clean zero-emoji UTF-8 output with all 5 sections and redacted PII", () => {
  const terms = parseRedactTerms("Persona Secreta");
  const records = [
    makeAuditedInput(
      "file_001.xls",
      makeParsedStatement({
        periodStart: "2026-01-01",
        periodEnd: "2026-01-31",
        openingBalanceMinor: 1_000_000,
        closingBalanceMinor: 900_000,
        rows: [
          {
            bookingDate: "2026-01-10",
            description: "TRANSF A PERSONA SECRETA 1098765432",
            amountMinor: -100_000,
          },
        ],
      }),
    ),
  ];

  const report = buildLocalAuditReport(records, {
    redactTerms: terms,
    generatedAtIso: "2026-12-03T00:00:00.000Z",
  });
  const md = renderAuditMarkdownReport(report);

  assert.equal(EMOJI_RE.test(md), false);
  assert.equal(MOJIBAKE_RE.test(md), false);
  assert.equal(md.includes("PERSONA SECRETA"), false);
  assert.equal(md.includes("1098765432"), false);
  assert.match(md, /## 1\. Parser and Math Gate Health/);
  assert.match(md, /## 2\. Cross-Account Transfer Map/);
  assert.match(md, /## 3\. Complex Credit and Special-Case Radar/);
  assert.match(md, /## 4\. Top 50 Frequent Normalized Descriptions/);
  assert.match(md, /## 5\. Period Continuity and Overlap Check/);
});

test("Redactor preserves formatted money and dates while redacting raw 6+ digit IDs and alphanumeric ref codes", () => {
  const sample =
    "Saldo $1.750.974,00 USD 1,750,974.00 Delta -8028.42 Fecha 2026-01-31 31/01/2026 " +
    "CC 1023456789 CTA 15400003534 ref: AB12345678CD aprobacion 0098765432A tarjeta bancolombia";
  const redacted = redactAuditText(sample);

  assert.match(redacted, /\$1\.750\.974,00/);
  assert.match(redacted, /1,750,974\.00/);
  assert.match(redacted, /-8028\.42/);
  assert.match(redacted, /2026-01-31/);
  assert.match(redacted, /31\/01\/2026/);
  assert.match(redacted, /tarjeta bancolombia/);
  assert.equal(redacted.includes("1023456789"), false);
  assert.equal(redacted.includes("15400003534"), false);
  assert.equal(redacted.includes("AB12345678CD"), false);
  assert.equal(redacted.includes("0098765432A"), false);
});

test("Folder-aware folderTag groups statements from the same folder into a single slot without leaking folder names", () => {
  const records = [
    makeAuditedInput(
      "file_001.pdf",
      makeParsedStatement({
        adapterId: "bogota-card-pdf",
        adapterLabel: "Banco de Bogota TC (PDF)",
        sourceFormat: "pdf",
        expectedAccountType: "liability_credit_card",
        periodStart: "2026-01-01",
        periodEnd: "2026-01-31",
        openingBalanceMinor: -100_000,
        closingBalanceMinor: -200_000,
      }),
      { folderTag: "dir_01" },
    ),
    makeAuditedInput(
      "file_002.pdf",
      makeParsedStatement({
        adapterId: "bogota-card-pdf",
        adapterLabel: "Banco de Bogota TC (PDF)",
        sourceFormat: "pdf",
        expectedAccountType: "liability_credit_card",
        periodStart: "2026-02-01",
        periodEnd: "2026-02-28",
        openingBalanceMinor: -200_000,
        closingBalanceMinor: -300_000,
      }),
      { folderTag: "dir_01" },
    ),
    makeAuditedInput(
      "file_003.pdf",
      makeParsedStatement({
        adapterId: "bogota-card-pdf",
        adapterLabel: "Banco de Bogota TC (PDF)",
        sourceFormat: "pdf",
        expectedAccountType: "liability_credit_card",
        periodStart: "2026-01-01",
        periodEnd: "2026-01-31",
        openingBalanceMinor: -50_000,
        closingBalanceMinor: -50_000,
      }),
      { folderTag: "dir_02" },
    ),
  ];

  const report = buildLocalAuditReport(records);
  assert.equal(report.files[0].accountSlot, "BdB-TC#1");
  assert.equal(report.files[1].accountSlot, "BdB-TC#1");
  assert.equal(report.files[2].accountSlot, "BdB-TC#2");
  assert.equal(report.files[0].folderTag, "dir_01");
  assert.equal(report.files[2].folderTag, "dir_02");

  const slot1Continuity = report.periodContinuity.find((c) => c.accountSlot === "BdB-TC#1");
  assert.ok(slot1Continuity);
  assert.equal(slot1Continuity.statementCount, 2);
  assert.equal(slot1Continuity.clean, true);
});

test("Layout dump formatter renders compact PDF coordinates, preserves high-signal lines, and redacts PII", () => {
  const terms = parseRedactTerms("Nombre Privado");
  const pdfItems = [
    { str: "EXTRACTO NOMBRE PRIVADO", x: 40, y: 760, width: 120, page: 1 },
    { str: "CC 1023456789", x: 300, y: 760, width: 80, page: 1 },
    { str: "Saldo anterior", x: 40, y: 720, width: 90, page: 1 },
    { str: "$1.750.974,00", x: 420, y: 720, width: 80, page: 1 },
  ];
  for (let i = 0; i < 30; i++) {
    pdfItems.push({
      str: `2026-01-10 COMPRA TIENDA ${i}`,
      x: 40,
      y: 680 - i * 14,
      width: 150,
      page: 2,
    });
  }
  pdfItems.push({ str: "Saldo final corte", x: 40, y: 120, width: 100, page: 3 });
  pdfItems.push({ str: "$1.500.000,00", x: 420, y: 120, width: 80, page: 3 });

  const summary = {
    fileId: "file_001.pdf",
    folderTag: "dir_01",
    relativeDepth: 1,
    sourceFormat: "pdf",
    adapterId: "unknown",
    adapterLabel: "Unknown",
    accountSlot: "Unknown#1",
    status: "math_unverified",
    currency: "COP",
    periodStart: "2026-01-01",
    periodEnd: "2026-01-31",
    rowCount: 1,
    openingBalanceMinor: null,
    closingBalanceMinor: null,
    sumDeltaMinor: 0,
    discrepancyMinor: 0,
    warnings: [],
    errorMessage: null,
  };
  const stmt = makeParsedStatement({
    adapterId: "unknown",
    sourceFormat: "pdf",
    rows: [{ bookingDate: "2026-01-10", description: "COMPRA NOMBRE PRIVADO", amountMinor: -10_000 }],
  });

  const md = renderLayoutDumpMarkdown({
    summary,
    statement: stmt,
    rawInput: { pdfItems },
    maxLines: 20,
    redactTerms: terms,
  });

  assert.equal(EMOJI_RE.test(md), false);
  assert.equal(MOJIBAKE_RE.test(md), false);
  assert.equal(md.includes("NOMBRE PRIVADO"), false);
  assert.equal(md.includes("1023456789"), false);
  assert.match(md, /\[p1 y=760\] x=40:"EXTRACTO \[REDACTED\]" \| x=300:"CC \[NUM\]"/);
  assert.match(md, /\$1\.750\.974,00/);
  assert.match(md, /Saldo final corte/);
  assert.match(md, /\[\.\.\. \d+ lines omitted \.\.\.\]/);

  const nonPassingSelected = selectFilesForLayoutDump([summary], "non-passing");
  assert.equal(nonPassingSelected.length, 1);
  const bundle = renderLayoutsBundle([md]);
  assert.match(bundle, /# CERBERONI Local Statement Layout Bundle/);
});

test("CLI --dump-layout integration creates report.json, individual layout files, and layouts-bundle.md without leaking folder names", async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cerberoni-audit-test-"));
  const inputDir = path.join(tmpRoot, "input");
  const outDir = path.join(tmpRoot, "out");
  const folderA = path.join(inputDir, "SecretFolderAlpha");
  const folderB = path.join(inputDir, "SecretFolderBeta");

  try {
    await fs.mkdir(folderA, { recursive: true });
    await fs.mkdir(folderB, { recursive: true });

    const csvContent = [
      "fecha,descripcion,valor",
      "2026-01-10,COMPRA SUPERMERCADO,-25000",
      "2026-01-15,TRANSF PERSONAL 1023456789,50000",
    ].join("\n");
    await fs.writeFile(path.join(folderA, "jan_secret_name.csv"), csvContent, "utf8");
    await fs.writeFile(path.join(folderB, "feb_secret_name.csv"), csvContent, "utf8");

    const scriptPath = path.resolve("scripts/treasury/audit-local-statements.mjs");
    await execFileAsync(
      process.execPath,
      [
        "--experimental-strip-types",
        scriptPath,
        "--dir",
        inputDir,
        "--out",
        outDir,
        "--dump-layout",
        "non-passing",
        "--max-lines",
        "40",
      ],
      { cwd: process.cwd() },
    );

    const reportJson = JSON.parse(await fs.readFile(path.join(outDir, "report.json"), "utf8"));
    const reportMd = await fs.readFile(path.join(outDir, "report.md"), "utf8");
    const bundleMd = await fs.readFile(path.join(outDir, "layouts-bundle.md"), "utf8");
    const file1Layout = await fs.readFile(path.join(outDir, "layouts", "file_001.csv.md"), "utf8");

    assert.equal(reportJson.totals.totalFiles, 2);
    assert.equal(reportJson.files[0].folderTag, "dir_01");
    assert.equal(reportJson.files[1].folderTag, "dir_02");
    assert.equal(reportMd.includes("SecretFolderAlpha"), false);
    assert.equal(reportMd.includes("jan_secret_name"), false);
    assert.equal(bundleMd.includes("1023456789"), false);
    assert.match(file1Layout, /## Layout Dump: file_001\.csv/);
    assert.match(bundleMd, /## Layout Dump: file_002\.csv/);
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("Cheatsheet builder groups by folder/slot and period, classifies 1:1/MULTI/UNMATCHED, and skips retail false positives", () => {
  const records = [
    // Folder B (feb) and Folder B (jan) to verify chronological period ordering
    makeAuditedInput(
      "file_002.pdf",
      makeParsedStatement({
        adapterId: "bancolombia-pdf",
        adapterLabel: "Bancolombia (PDF)",
        sourceFormat: "pdf",
        expectedAccountType: "asset_bank",
        periodStart: "2026-02-01",
        periodEnd: "2026-02-28",
        rows: [
          {
            bookingDate: "2026-02-15",
            description: "ENVIO A OTRA LLAVE JUAN PEREZ",
            amountMinor: -90_000,
          },
          {
            bookingDate: "2026-02-05",
            description: "PAGO TARJETA GUAMA",
            amountMinor: -120_000,
          },
        ],
      }),
      { folderTag: "dir_01" },
    ),
    makeAuditedInput(
      "file_001.pdf",
      makeParsedStatement({
        adapterId: "bancolombia-pdf",
        adapterLabel: "Bancolombia (PDF)",
        sourceFormat: "pdf",
        expectedAccountType: "asset_bank",
        periodStart: "2026-01-01",
        periodEnd: "2026-01-31",
        rows: [
          {
            bookingDate: "2026-01-12",
            description: "TRANSFERENCIA CTA SUC VIRTUAL A NEQUI",
            amountMinor: -500_000,
          },
          {
            bookingDate: "2026-01-20",
            description: "PAGO PSE NU",
            amountMinor: -100_000,
          },
          {
            bookingDate: "2026-01-25",
            description: "NEQUI DE TERCERO 1098765432",
            amountMinor: 50_000,
          },
          {
            bookingDate: "2026-01-26",
            description: "DISPOSICION DE RAPPICARD",
            amountMinor: -75_000,
          },
        ],
      }),
      { folderTag: "dir_01" },
    ),
    makeAuditedInput(
      "file_003.pdf",
      makeParsedStatement({
        adapterId: "nequi-pdf",
        adapterLabel: "Nequi (PDF)",
        sourceFormat: "pdf",
        expectedAccountType: "asset_wallet",
        periodStart: "2026-01-01",
        periodEnd: "2026-01-31",
        rows: [
          {
            bookingDate: "2026-01-13",
            description: "RECIBIDO DESDE BANCOLOMBIA",
            amountMinor: 500_000,
          },
        ],
      }),
      { folderTag: "dir_02" },
    ),
    makeAuditedInput(
      "file_004.pdf",
      makeParsedStatement({
        adapterId: "nu-pdf",
        adapterLabel: "Nu TC (PDF)",
        sourceFormat: "pdf",
        expectedAccountType: "liability_credit_card",
        periodStart: "2026-01-01",
        periodEnd: "2026-01-31",
        rows: [
          {
            bookingDate: "2026-01-20",
            description: "ABONO SU PAGO GRACIAS",
            amountMinor: 100_000,
          },
          {
            bookingDate: "2026-01-21",
            description: "ABONO SU PAGO GRACIAS",
            amountMinor: 100_000,
          },
          // Retail merchant with exact opposite amount to NEQUI DE TERCERO (+50_000) -> MUST NOT MATCH!
          {
            bookingDate: "2026-01-25",
            description: "COMPRA EXITO LAURELES",
            amountMinor: -50_000,
          },
        ],
      }),
      { folderTag: "dir_03" },
    ),
  ];

  const fileMeta = {
    "file_001.pdf": { folderName: "01-Bancolombia", fileName: "bancolombia-2026-01.pdf" },
    "file_002.pdf": { folderName: "01-Bancolombia", fileName: "bancolombia-2026-02.pdf" },
    "file_003.pdf": { folderName: "02-Nequi", fileName: "nequi-2026-01.pdf" },
    "file_004.pdf": { folderName: "03-Nu-TC", fileName: "nu-tc-2026-01.pdf" },
  };

  const cheatsheet = buildBackfillCheatsheet(records, {
    fileMeta,
    redactTerms: ["Juan Perez"],
    generatedAtIso: "2026-12-03T00:00:00.000Z",
  });

  // Groups sorted by folderName / accountSlot
  assert.deepEqual(
    cheatsheet.groups.map((g) => g.groupKey),
    [
      "01-Bancolombia / Bancolombia-Ahorros#1",
      "02-Nequi / Nequi#1",
      "03-Nu-TC / Nu-TC#1",
    ],
  );

  // Statements within 01-Bancolombia ordered chronologically (jan then feb)
  const bcolGroup = cheatsheet.groups[0];
  assert.deepEqual(
    bcolGroup.statements.map((s) => s.fileName),
    ["bancolombia-2026-01.pdf", "bancolombia-2026-02.pdf"],
  );

  // Rows within jan ordered by bookingDate
  const janRows = bcolGroup.statements[0].rows;
  assert.equal(janRows[0].bookingDate, "2026-01-12");
  assert.equal(janRows[0].matchStatus, "1:1 MATCH");
  assert.equal(janRows[0].candidates[0].folderName, "02-Nequi");
  assert.equal(janRows[0].candidates[0].accountSlot, "Nequi#1");
  assert.equal(janRows[0].candidates[0].fileName, "nequi-2026-01.pdf");

  assert.equal(janRows[1].bookingDate, "2026-01-20");
  assert.equal(janRows[1].matchStatus, "MULTI");
  assert.equal(janRows[1].candidates.length, 2);

  // NEQUI DE TERCERO (+50_000) MUST NOT match COMPRA EXITO LAURELES (-50_000)
  assert.equal(janRows[2].bookingDate, "2026-01-25");
  assert.equal(janRows[2].matchStatus, "UNMATCHED");

  // DISPOSICION DE RAPPICARD included as UNMATCHED
  assert.equal(janRows[3].bookingDate, "2026-01-26");
  assert.equal(janRows[3].matchStatus, "UNMATCHED");

  // Feb rows sorted chronologically (2026-02-05 before 2026-02-15)
  const febRows = bcolGroup.statements[1].rows;
  assert.deepEqual(
    febRows.map((r) => r.bookingDate),
    ["2026-02-05", "2026-02-15"],
  );

  // Retail merchant EXITO is NOT in Nu-TC cheatsheet rows
  const nuRows = cheatsheet.groups[2].statements[0].rows;
  assert.equal(nuRows.some((r) => r.rawDesc.includes("EXITO")), false);

  const md = renderBackfillCheatsheetMarkdown(cheatsheet);
  assert.equal(EMOJI_RE.test(md), false);
  assert.equal(MOJIBAKE_RE.test(md), false);
  assert.match(md, /LOCAL-ONLY -- DO NOT SHARE OR COMMIT/);
  assert.match(md, /\| Date \| Amount \| Description \| Match Status \| Suggested Counterpart \| Counterpart Detail \(date, description, file\) \|/);
  assert.match(md, /\| 1:1 MATCH \| 02-Nequi \/ Nequi#1 \|/);
  assert.match(md, /\| MULTI \(2\) \| 03-Nu-TC \/ Nu-TC#1 \|/);
  assert.match(md, /\| UNMATCHED \| likely third-party or secondary account \|/);
  // Unredacted descriptions/folder labels preserved for owner reference
  assert.match(md, /JUAN PEREZ/);
  assert.match(md, /1098765432/);
});

test("CLI --cheatsheet writes local-only backfill-cheatsheet.md while keeping report.md and report.json redacted", async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cerberoni-cheatsheet-test-"));
  const inputDir = path.join(tmpRoot, "input");
  const outDefault = path.join(tmpRoot, "out-default");
  const outCheatsheet = path.join(tmpRoot, "out-cheatsheet");
  const folderBank = path.join(inputDir, "SecretBankFolder");
  const folderWallet = path.join(inputDir, "SecretNequiFolder");

  try {
    await fs.mkdir(folderBank, { recursive: true });
    await fs.mkdir(folderWallet, { recursive: true });

    await fs.writeFile(
      path.join(folderBank, "secret_bank_jan.csv"),
      [
        "fecha,descripcion,valor",
        "2026-01-10,COMPRA EXITO,-50000",
        "2026-01-12,TRANSF A NEQUI 1023456789,-200000",
        "2026-01-15,PAGO PSE PERSONA PRIVADA,-80000",
      ].join("\n"),
      "utf8",
    );
    await fs.writeFile(
      path.join(folderWallet, "secret_nequi_jan.csv"),
      [
        "fecha,descripcion,valor",
        "2026-01-13,RECIBIDO BANCOLOMBIA,200000",
        "2026-01-10,NEQUI TERCERO,50000",
      ].join("\n"),
      "utf8",
    );

    const scriptPath = path.resolve("scripts/treasury/audit-local-statements.mjs");

    // 1. Default run (no --cheatsheet): must NOT create backfill-cheatsheet.md
    await execFileAsync(
      process.execPath,
      ["--experimental-strip-types", scriptPath, "--dir", inputDir, "--out", outDefault],
      { cwd: process.cwd() },
    );
    const defaultFiles = await fs.readdir(outDefault);
    assert.equal(defaultFiles.includes("backfill-cheatsheet.md"), false);

    // 2. Opt-in --cheatsheet run: creates backfill-cheatsheet.md, keeps report.md & report.json redacted
    await execFileAsync(
      process.execPath,
      [
        "--experimental-strip-types",
        scriptPath,
        "--dir",
        inputDir,
        "--out",
        outCheatsheet,
        "--cheatsheet",
      ],
      {
        cwd: process.cwd(),
        env: { ...process.env, TREASURY_AUDIT_REDACT_TERMS: "Persona Privada" },
      },
    );

    const reportMd = await fs.readFile(path.join(outCheatsheet, "report.md"), "utf8");
    const reportJson = await fs.readFile(path.join(outCheatsheet, "report.json"), "utf8");
    const cheatsheetMd = await fs.readFile(
      path.join(outCheatsheet, "backfill-cheatsheet.md"),
      "utf8",
    );

    // report.md and report.json stay strictly redacted
    for (const redactedOut of [reportMd, reportJson]) {
      assert.equal(redactedOut.includes("SecretBankFolder"), false);
      assert.equal(redactedOut.includes("SecretNequiFolder"), false);
      assert.equal(redactedOut.includes("secret_bank_jan"), false);
      assert.equal(redactedOut.includes("PERSONA PRIVADA"), false);
      assert.equal(redactedOut.includes("1023456789"), false);
    }

    // backfill-cheatsheet.md has local-only banner and unredacted details
    assert.match(cheatsheetMd, /LOCAL-ONLY -- DO NOT SHARE OR COMMIT/);
    assert.match(cheatsheetMd, /SecretBankFolder/);
    assert.match(cheatsheetMd, /secret_bank_jan\.csv/);
    assert.match(cheatsheetMd, /1023456789/);
    assert.match(cheatsheetMd, /PERSONA PRIVADA/);
    assert.match(cheatsheetMd, /1:1 MATCH/);
    assert.match(cheatsheetMd, /UNMATCHED/);
    // Retail EXITO must not match NEQUI TERCERO
    assert.equal(cheatsheetMd.includes("COMPRA EXITO"), false);
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});
