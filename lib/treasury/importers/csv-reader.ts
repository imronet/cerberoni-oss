export function detectDelimiter(text: string): string {
  const sample = text.replace(/\r\n?/g, "\n").split("\n").slice(0, 10).join("\n");
  const candidates = [",", ";", "\t"].map((delimiter) => {
    const widths = new Map<number, number>();
    for (const row of parseCsvMatrix(sample, delimiter)) {
      if (row.length > 1) widths.set(row.length, (widths.get(row.length) ?? 0) + 1);
    }
    const score = Math.max(0, ...[...widths].map(([width, count]) => (width - 1) * count));
    return { delimiter, score };
  });
  return candidates.sort((a, b) => b.score - a.score)[0].delimiter;
}

export function parseCsvMatrix(text: string, delimiter?: string): string[][] {
  const sep = delimiter ?? detectDelimiter(text);
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  const clean = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");

  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (inQuotes) {
      if (ch === "\"") {
        if (clean[i + 1] === "\"") {
          field += "\"";
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === "\"") {
      inQuotes = true;
    } else if (ch === sep) {
      row.push(field.trim());
      field = "";
    } else if (ch === "\n") {
      row.push(field.trim());
      if (row.some((cell) => cell.length > 0)) rows.push(row);
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }
  row.push(field.trim());
  if (row.some((cell) => cell.length > 0)) rows.push(row);
  return rows;
}
