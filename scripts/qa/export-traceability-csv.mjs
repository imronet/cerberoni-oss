import fs from "node:fs";
import path from "node:path";

const DEFAULT_MATRIX_PATH = path.resolve("docs/qa/test-traceability-matrix.md");

const COMPONENT_BY_PREFIX = {
  TREAS: "Treasury",
  MEM: "Treasury Memory",
  SENT: "Sentinel",
  ORAC: "Oracle",
  BEAST: "Beast Workers",
  UI: "Card Engine & UI",
};

const PRIORITY_BY_RISK = {
  P0: "Highest",
  P1: "High",
  P2: "Medium",
};

function stripBackticks(value) {
  return value.trim().replace(/^`+|`+$/g, "").trim();
}

function csvCell(value) {
  const text = String(value ?? "");
  return `"${text.replace(/"/g, '""')}"`;
}

export function parseTraceabilityMatrix(markdown) {
  const rows = [];
  for (const rawLine of markdown.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("|")) continue;
    const cells = line.slice(1, -1).split("|").map(stripBackticks);
    if (cells.length !== 6) continue;
    const [testId, domainFeature, riskLevel, technique, testRef, layer] = cells;
    if (!/^TC-[A-Z]+-\d{3}$/.test(testId)) continue;

    const prefix = testId.split("-")[1];
    rows.push({
      testId,
      domainFeature,
      riskLevel,
      technique,
      testRef,
      layer,
      component: COMPONENT_BY_PREFIX[prefix] ?? "Core",
      priority: PRIORITY_BY_RISK[riskLevel] ?? "Medium",
    });
  }
  return rows;
}

export function toJiraXrayCsv(rows) {
  const headers = [
    "Summary",
    "Issue Type",
    "Component",
    "Priority",
    "Test Type",
    "Labels",
    "Automation Status",
    "Automated Script Reference",
  ];

  const lines = [headers.map(csvCell).join(",")];
  for (const row of rows) {
    const labels = [
      row.testId,
      row.riskLevel,
      row.layer.toLowerCase(),
      row.technique.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, ""),
    ].join(" ");

    lines.push([
      `[${row.testId}] ${row.domainFeature}`,
      "Test",
      row.component,
      row.priority,
      `Automated (${row.layer})`,
      labels,
      "Automated",
      row.testRef,
    ].map(csvCell).join(","));
  }
  return `${lines.join("\n")}\n`;
}

function main(argv) {
  let outPath = null;
  let checkOnly = false;
  let matrixPath = DEFAULT_MATRIX_PATH;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--check") {
      checkOnly = true;
    } else if (arg === "--out" && argv[i + 1]) {
      outPath = path.resolve(argv[++i]);
    } else if (arg === "--matrix" && argv[i + 1]) {
      matrixPath = path.resolve(argv[++i]);
    }
  }

  const markdown = fs.readFileSync(matrixPath, "utf8");
  const rows = parseTraceabilityMatrix(markdown);
  if (rows.length === 0) {
    console.error(`No traceable test cases found in ${matrixPath}`);
    process.exit(1);
  }

  const csv = toJiraXrayCsv(rows);
  if (checkOnly) {
    const lineCount = csv.trimEnd().split("\n").length;
    console.log(`QA traceability check passed: ${rows.length} test cases, ${lineCount} CSV lines.`);
    return;
  }

  if (outPath) {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, csv, "utf8");
    console.log(`Wrote ${rows.length} test cases to ${outPath}`);
  } else {
    process.stdout.write(csv);
  }
}

main(process.argv.slice(2));
