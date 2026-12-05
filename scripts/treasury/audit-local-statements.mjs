#!/usr/bin/env node

// 100% local, offline CLI statement auditor wired to CERBERONI's real 3-layer importers.
// Zero private data, raw paths, or passwords ever leave the machine or appear in reports.

import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

import {
  buildBackfillCheatsheet,
  buildLocalAuditReport,
  renderAuditMarkdownReport,
  renderBackfillCheatsheetMarkdown,
  renderLayoutDumpMarkdown,
  renderLayoutsBundle,
  selectFilesForLayoutDump,
} from "../../lib/treasury/audit-local.ts";
import { parseRedactTerms } from "../../lib/treasury/audit-redactor.ts";
import {
  parseStatementFile,
  parseStatementWithRegistry,
} from "../../lib/treasury/importers/index.ts";
import {
  groupPdfItemsByLine,
  toStatementPdfItem,
} from "../../lib/treasury/importers/pdf-reader.ts";
import { evaluateMathGate } from "../../lib/treasury/reconcile.ts";

const SUPPORTED_EXTS = new Set([".pdf", ".xlsx", ".xls", ".csv"]);
const require = createRequire(import.meta.url);

function printUsage() {
  console.log(
    [
      "Usage: pnpm treasury:audit-local -- --dir \"<folder>\" [--out \"tmp/treasury-audit\"] [--dump-layout <ids|non-passing>] [--max-lines <n>] [--cheatsheet]",
      "",
      "Options:",
      "  --dir <folder>            Root directory containing local bank/card statements (.pdf, .xlsx, .xls, .csv)",
      "  --out <folder>            Output directory for report.md and report.json (default: tmp/treasury-audit)",
      "  --dump-layout <spec>      Comma-separated file IDs (e.g. file_025.pdf,file_067.pdf) or 'non-passing'",
      "  --max-lines <n>           Max raw layout lines per dumped file (default: 110)",
      "  --cheatsheet              Write local-only unredacted backfill-cheatsheet.md in --out (off by default)",
      "  --help, -h                Show this help message and exit",
      "",
      "Environment variables (optional, never logged or written to disk):",
      "  TREASURY_AUDIT_PASSWORDS     Comma or semicolon separated candidate PDF passwords",
      "  TREASURY_AUDIT_REDACT_TERMS  Comma separated custom PII terms to redact as [REDACTED]",
    ].join("\n"),
  );
}

function parseArgs(argv) {
  let dir = "";
  let out = "tmp/treasury-audit";
  let dumpLayout = "";
  let maxLines = 110;
  let cheatsheet = false;
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--cheatsheet") {
      cheatsheet = true;
    } else if (arg === "--dir" && i + 1 < argv.length) {
      dir = argv[++i];
    } else if (arg.startsWith("--dir=")) {
      dir = arg.slice("--dir=".length);
    } else if (arg === "--out" && i + 1 < argv.length) {
      out = argv[++i];
    } else if (arg.startsWith("--out=")) {
      out = arg.slice("--out=".length);
    } else if (arg === "--dump-layout" && i + 1 < argv.length) {
      dumpLayout = argv[++i];
    } else if (arg.startsWith("--dump-layout=")) {
      dumpLayout = arg.slice("--dump-layout=".length);
    } else if (arg === "--max-lines" && i + 1 < argv.length) {
      maxLines = Number(argv[++i]);
    } else if (arg.startsWith("--max-lines=")) {
      maxLines = Number(arg.slice("--max-lines=".length));
    } else if (arg === "--") {
      continue;
    } else {
      throw new Error(`Unknown or incomplete argument: ${arg}`);
    }
  }

  if (!Number.isInteger(maxLines) || maxLines < 10) {
    throw new Error("--max-lines must be an integer >= 10.");
  }

  return { dir, out, dumpLayout, maxLines, cheatsheet, help };
}

function parseCandidatePasswords(raw) {
  if (!raw) return [];
  const seen = new Set();
  const out = [];
  for (const part of raw.split(/[;,]/)) {
    const pwd = part.trim();
    if (!pwd || seen.has(pwd)) continue;
    seen.add(pwd);
    out.push(pwd);
  }
  return out;
}

async function collectStatementFiles(rootDir) {
  const results = [];

  async function walk(currentDir, depth) {
    const entries = await fs.readdir(currentDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name, "en"));
    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath, depth + 1);
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (SUPPORTED_EXTS.has(ext)) {
          const relPath = path.relative(rootDir, fullPath);
          const relDir = path.dirname(relPath).replace(/\\/g, "/");
          results.push({
            fullPath,
            relPath,
            relDir,
            depth,
            ext,
          });
        }
      }
    }
  }

  await walk(rootDir, 0);
  results.sort((a, b) => a.relPath.localeCompare(b.relPath, "en"));

  const uniqueDirs = [...new Set(results.map((r) => r.relDir))].sort((a, b) =>
    a.localeCompare(b, "en"),
  );
  const folderTags = new Map(
    uniqueDirs.map((d, idx) => [d, `dir_${String(idx + 1).padStart(2, "0")}`]),
  );

  return results.map((r) => ({
    ...r,
    folderTag: folderTags.get(r.relDir) ?? "dir_01",
  }));
}

let pdfjsContextPromise = null;

async function getPdfJsContext() {
  if (!pdfjsContextPromise) {
    pdfjsContextPromise = (async () => {
      const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
      const pkgDir = path.dirname(require.resolve("pdfjs-dist/package.json"));
      const workerPath = path.join(pkgDir, "legacy", "build", "pdf.worker.mjs");
      pdfjs.GlobalWorkerOptions.workerSrc = pathToFileURL(workerPath).href;

      const cMapUrl = pathToFileURL(path.join(pkgDir, "cmaps") + path.sep).href;
      const standardFontDataUrl = pathToFileURL(path.join(pkgDir, "standard_fonts") + path.sep).href;
      return { pdfjs, cMapUrl, standardFontDataUrl };
    })();
  }
  return pdfjsContextPromise;
}

async function tryExtractPdfItemsOnce(bytes, password) {
  const { pdfjs, cMapUrl, standardFontDataUrl } = await getPdfJsContext();
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);

  const loadingTask = pdfjs.getDocument({
    data: copy,
    password: password || undefined,
    useSystemFonts: false,
    disableFontFace: true,
    isEvalSupported: false,
    cMapUrl,
    cMapPacked: true,
    standardFontDataUrl,
    verbosity: 0,
  });

  try {
    const doc = await loadingTask.promise;
    const items = [];
    for (let pageNum = 1; pageNum <= doc.numPages; pageNum++) {
      const page = await doc.getPage(pageNum);
      const content = await page.getTextContent();
      for (const entry of content.items) {
        if (!("str" in entry)) continue;
        const item = toStatementPdfItem(entry, pageNum);
        if (item) items.push(item);
      }
      page.cleanup();
    }
    return items;
  } finally {
    await loadingTask.destroy();
  }
}

async function extractPdfTextItemsInNode(bytes, passwords) {
  try {
    const items = await tryExtractPdfItemsOnce(bytes, undefined);
    return { ok: true, items };
  } catch (err) {
    if (err?.name !== "PasswordException") throw err;
  }

  for (const pwd of passwords) {
    try {
      const items = await tryExtractPdfItemsOnce(bytes, pwd);
      return { ok: true, items };
    } catch (err) {
      if (err?.name !== "PasswordException") throw err;
    }
  }

  return { ok: false, reason: "encrypted_unopened" };
}

function hashOpaqueHint(raw) {
  return crypto.createHash("sha256").update(raw).digest("hex").slice(0, 8);
}

function deriveAccountHintFromStatement(statement, input) {
  if (statement.accountHint?.trim()) {
    return hashOpaqueHint(`${statement.adapterId}|${statement.accountHint.trim()}`);
  }
  let sampleText = "";
  if (input.pdfItems?.length) {
    sampleText = groupPdfItemsByLine(input.pdfItems)
      .slice(0, 40)
      .map((l) => l.text)
      .join("\n");
  } else if (input.spreadsheetRows?.length) {
    sampleText = input.spreadsheetRows
      .slice(0, 20)
      .map((r) => r.join(" "))
      .join("\n");
  } else if (input.text) {
    sampleText = input.text.split(/\r?\n/).slice(0, 25).join("\n");
  }

  const acctMatch = sampleText.match(
    /(?:cuenta|tarjeta|producto|contrato|nro\.?|numero)\s*(?:de\s+(?:ahorros|corriente|credito))?\s*[:#-]?\s*([*\dxX-]{4,24})/i,
  );
  if (acctMatch?.[1]) {
    const digits = acctMatch[1].replace(/\D/g, "");
    const tail = digits.length >= 4 ? digits.slice(-4) : acctMatch[1];
    return hashOpaqueHint(`${statement.adapterId}|${tail}`);
  }
  return null;
}

async function auditSingleFile(entry, index, passwords, keepRawLayout) {
  const fileId = `file_${String(index + 1).padStart(3, "0")}${entry.ext}`;
  const sourceFormat = entry.ext === ".pdf" ? "pdf" : entry.ext === ".csv" ? "csv" : "xls";

  try {
    const nodeBuf = await fs.readFile(entry.fullPath);

    if (sourceFormat === "pdf") {
      const bytes = new Uint8Array(nodeBuf.buffer, nodeBuf.byteOffset, nodeBuf.byteLength);
      const pdfResult = await extractPdfTextItemsInNode(bytes, passwords);
      if (!pdfResult.ok) {
        return {
          record: {
            fileId,
            folderTag: entry.folderTag,
            relativeDepth: entry.depth,
            sourceFormat,
            status: "encrypted_unopened",
            statement: null,
            mathGate: null,
            accountHint: null,
            errorMessage: null,
          },
          rawInput: {},
        };
      }

      const input = {
        filename: fileId,
        format: "pdf",
        currency: "COP",
        pdfItems: pdfResult.items,
      };
      const statement = parseStatementWithRegistry(input);
      const mathGate = evaluateMathGate(statement);
      const status =
        mathGate.status === "passed"
          ? "passed_math_gate"
          : mathGate.status === "failed"
            ? "failed_math_gate"
            : "math_unverified";

      return {
        record: {
          fileId,
          folderTag: entry.folderTag,
          relativeDepth: entry.depth,
          sourceFormat,
          status,
          statement,
          mathGate,
          accountHint: deriveAccountHintFromStatement(statement, input),
          errorMessage: null,
        },
        rawInput: keepRawLayout ? { pdfItems: pdfResult.items } : {},
      };
    }

    const arrayBuffer = nodeBuf.buffer.slice(
      nodeBuf.byteOffset,
      nodeBuf.byteOffset + nodeBuf.byteLength,
    );
    const { input, statement } = await parseStatementFile({
      filename: fileId,
      format: sourceFormat,
      currency: "COP",
      buffer: arrayBuffer,
    });
    const mathGate = evaluateMathGate(statement);
    const status =
      mathGate.status === "passed"
        ? "passed_math_gate"
        : mathGate.status === "failed"
          ? "failed_math_gate"
          : "math_unverified";

    return {
      record: {
        fileId,
        folderTag: entry.folderTag,
        relativeDepth: entry.depth,
        sourceFormat,
        status,
        statement,
        mathGate,
        accountHint: deriveAccountHintFromStatement(statement, input),
        errorMessage: null,
      },
      rawInput: keepRawLayout
        ? { spreadsheetRows: input.spreadsheetRows, text: input.text }
        : {},
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      record: {
        fileId,
        folderTag: entry.folderTag,
        relativeDepth: entry.depth,
        sourceFormat,
        status: "parse_error",
        statement: null,
        mathGate: null,
        accountHint: null,
        errorMessage: message,
      },
      rawInput: {},
    };
  }
}

async function main() {
  const { dir, out, dumpLayout, maxLines, cheatsheet, help } = parseArgs(process.argv.slice(2));
  if (help) {
    printUsage();
    process.exit(0);
  }

  if (!dir) {
    console.error("Error: --dir is required.");
    printUsage();
    process.exit(1);
  }

  const rootDir = path.resolve(dir);
  const stat = await fs.stat(rootDir).catch(() => null);
  if (!stat || !stat.isDirectory()) {
    console.error("Error: --dir does not exist or is not a directory.");
    process.exit(1);
  }

  const passwords = parseCandidatePasswords(process.env.TREASURY_AUDIT_PASSWORDS);
  const redactTerms = parseRedactTerms(process.env.TREASURY_AUDIT_REDACT_TERMS);
  const keepRawLayout = Boolean(dumpLayout.trim());

  const files = await collectStatementFiles(rootDir);
  const records = [];
  const rawByFileId = new Map();
  for (const [idx, entry] of files.entries()) {
    const result = await auditSingleFile(entry, idx, passwords, keepRawLayout);
    records.push(result.record);
    if (keepRawLayout) {
      rawByFileId.set(result.record.fileId, result);
    }
  }

  const report = buildLocalAuditReport(records, { redactTerms });
  const markdown = renderAuditMarkdownReport(report);

  const outDir = path.resolve(out);
  await fs.mkdir(outDir, { recursive: true });
  const mdPath = path.join(outDir, "report.md");
  const jsonPath = path.join(outDir, "report.json");
  await fs.writeFile(mdPath, markdown, "utf8");
  await fs.writeFile(jsonPath, JSON.stringify(report, null, 2) + "\n", "utf8");

  if (keepRawLayout) {
    const selected = selectFilesForLayoutDump(report.files, dumpLayout);
    const layoutsDir = path.join(outDir, "layouts");
    await fs.mkdir(layoutsDir, { recursive: true });
    const dumps = [];
    for (const summary of selected) {
      const entry = rawByFileId.get(summary.fileId);
      const dumpMd = renderLayoutDumpMarkdown({
        summary,
        statement: entry?.record.statement ?? null,
        rawInput: entry?.rawInput ?? {},
        maxLines,
        redactTerms,
      });
      dumps.push(dumpMd);
      await fs.writeFile(path.join(layoutsDir, `${summary.fileId}.md`), dumpMd, "utf8");
    }
    const bundlePath = path.join(outDir, "layouts-bundle.md");
    await fs.writeFile(bundlePath, renderLayoutsBundle(dumps), "utf8");
    console.log(
      `Dumped ${selected.length} layouts to ${path.relative(process.cwd(), layoutsDir)} and ${path.relative(process.cwd(), bundlePath)}.`,
    );
  }

  console.log(
    `Audited ${report.totals.totalFiles} files (${report.totals.totalRows} rows): ` +
      `${report.totals.passedMathGate} passed, ${report.totals.failedMathGate} failed, ` +
      `${report.totals.mathUnverified} unverified, ${report.totals.encryptedUnopened} encrypted_unopened, ` +
      `${report.totals.parseError} parse_error.`,
  );
  console.log(`Wrote ${path.relative(process.cwd(), mdPath)} and ${path.relative(process.cwd(), jsonPath)}.`);

  if (cheatsheet) {
    const fileMeta = new Map();
    for (const [idx, entry] of files.entries()) {
      const fileId = `file_${String(idx + 1).padStart(3, "0")}${entry.ext}`;
      fileMeta.set(fileId, {
        folderName: entry.relDir === "." ? "(root)" : entry.relDir,
        fileName: path.basename(entry.fullPath),
      });
    }
    const cheatsheetModel = buildBackfillCheatsheet(records, {
      fileMeta,
      redactTerms,
    });
    const cheatsheetPath = path.join(outDir, "backfill-cheatsheet.md");
    await fs.writeFile(
      cheatsheetPath,
      renderBackfillCheatsheetMarkdown(cheatsheetModel),
      "utf8",
    );
    console.log(`Wrote ${path.relative(process.cwd(), cheatsheetPath)}.`);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
