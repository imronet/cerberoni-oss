const ZIP_LIMIT = 20 * 1024 * 1024;
const LOCAL_HEADER = 0x04034b50;
const CENTRAL_HEADER = 0x02014b50;
const END_OF_DIRECTORY = 0x06054b50;
const decoder = new TextDecoder("utf-8", { fatal: true });

export function hasXlsxZipSignature(buffer: ArrayBuffer): boolean {
  return buffer.byteLength >= 4 && new DataView(buffer).getUint32(0, true) === LOCAL_HEADER;
}

function invalidWorkbook(): never {
  throw new Error("Invalid or unsupported XLSX workbook.");
}

interface ZipEntry {
  localHeaderOffset: number;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
}

function readZipDirectory(buffer: ArrayBuffer) {
  const view = new DataView(buffer);
  if (!hasXlsxZipSignature(buffer) || view.byteLength < 22) invalidWorkbook();

  let end = view.byteLength - 22;
  const earliestEnd = Math.max(0, end - 0xffff);
  for (; end >= earliestEnd; end--) {
    if (view.getUint32(end, true) === END_OF_DIRECTORY &&
        end + 22 + view.getUint16(end + 20, true) === view.byteLength) break;
  }
  if (end < earliestEnd || view.getUint32(end + 4, true) !== 0) invalidWorkbook();
  const count = view.getUint16(end + 10, true);
  const directorySize = view.getUint32(end + 12, true);
  const directoryStart = view.getUint32(end + 16, true);
  if (count === 0xffff || count !== view.getUint16(end + 8, true) ||
      directoryStart + directorySize !== end) invalidWorkbook();

  const entries = new Map<string, ZipEntry>();
  let totalSize = 0;
  let cursor = directoryStart;
  for (let index = 0; index < count; index++) {
    if (cursor + 46 > end || view.getUint32(cursor, true) !== CENTRAL_HEADER) invalidWorkbook();
    const flags = view.getUint16(cursor + 8, true);
    const method = view.getUint16(cursor + 10, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const uncompressedSize = view.getUint32(cursor + 24, true);
    const centralNameLength = view.getUint16(cursor + 28, true);
    const next = cursor + 46 + centralNameLength + view.getUint16(cursor + 30, true) + view.getUint16(cursor + 32, true);
    const localHeaderOffset = view.getUint32(cursor + 42, true);
    totalSize += uncompressedSize;
    if (totalSize > ZIP_LIMIT) throw new Error("XLSX exceeds the 20 MB uncompressed limit.");
    if (next > end || !centralNameLength || localHeaderOffset + 30 > directoryStart ||
        view.getUint16(cursor + 34, true) !== 0 || (flags & 1) !== 0 ||
        (method !== 0 && method !== 8)) invalidWorkbook();
    const name = decoder.decode(new Uint8Array(buffer, cursor + 46, centralNameLength));
    if (!name.endsWith("/") && (compressedSize !== 0 || uncompressedSize !== 0)) {
      if (entries.has(name)) invalidWorkbook();
      entries.set(name, { localHeaderOffset, method, compressedSize, uncompressedSize });
    }
    cursor = next;
  }
  if (cursor !== end) invalidWorkbook();

  async function readXml(name: string): Promise<string | null> {
    const entry = entries.get(name);
    if (!entry) return null;
    const { localHeaderOffset, method, compressedSize, uncompressedSize } = entry;
    if (view.getUint32(localHeaderOffset, true) !== LOCAL_HEADER ||
        view.getUint16(localHeaderOffset + 8, true) !== method ||
        (view.getUint16(localHeaderOffset + 6, true) & 1) !== 0) invalidWorkbook();

    // The local extra field may have a different length from the central directory entry.
    const localNameLength = view.getUint16(localHeaderOffset + 26, true);
    const localExtraLength = view.getUint16(localHeaderOffset + 28, true);
    const localNameStart = localHeaderOffset + 30;
    const dataStart = localNameStart + localNameLength + localExtraLength;
    if (dataStart + compressedSize > directoryStart ||
        decoder.decode(new Uint8Array(buffer, localNameStart, localNameLength)) !== name) invalidWorkbook();

    let contents: Uint8Array;
    if (method === 0) {
      if (compressedSize !== uncompressedSize) invalidWorkbook();
      contents = new Uint8Array(buffer, dataStart, compressedSize);
    } else {
      const compressed = new Uint8Array(buffer, dataStart, compressedSize).slice();
      const source = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(compressed);
          controller.close();
        },
      });
      const reader = source.pipeThrough(new DecompressionStream("deflate-raw")).getReader();
      contents = new Uint8Array(uncompressedSize);
      let written = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (written + value.length > uncompressedSize) {
            await reader.cancel();
            invalidWorkbook();
          }
          contents.set(value, written);
          written += value.length;
        }
      } finally {
        reader.releaseLock();
      }
      if (written !== uncompressedSize) invalidWorkbook();
    }

    const xml = decoder.decode(contents).replace(/^\uFEFF/, "");
    if (/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(xml)) invalidWorkbook();
    return xml;
  }

  return { entries, readXml };
}

function elements(xml: string, name: string) {
  const tag = `(?:[\\w.-]+:)?${name}`;
  return xml.matchAll(new RegExp(`<${tag}(?=\\s|/?>)([^<>]*?)(?:\\s*/>|(?<!/)>([\\s\\S]*?)</${tag}\\s*>)`, "g"));
}

function attribute(attributes: string, name: string): string | undefined {
  const match = attributes.match(new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`));
  return match ? decodeXml(match[1] ?? match[2]) : undefined;
}

function decodeXml(text: string): string {
  const entities: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
  return text.replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (original, entity: string) => {
    if (!entity.startsWith("#")) return entities[entity] ?? original;
    const hex = entity[1]?.toLowerCase() === "x";
    const code = Number.parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10);
    if (code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) invalidWorkbook();
    return String.fromCodePoint(code);
  });
}

function richText(xml: string): string {
  const withoutPhonetics = xml.replace(/<(?:[\w.-]+:)?rPh\b[^>]*>[\s\S]*?<\/(?:[\w.-]+:)?rPh\s*>/g, "");
  return Array.from(elements(withoutPhonetics, "t"), (match) => decodeXml(match[2] ?? "")).join("");
}

function readDateStyles(styles: string): boolean[] {
  const customFormats = new Set<number>();
  const formats = elements(styles, "numFmts").next().value?.[2] ?? "";
  for (const [, attrs] of elements(formats, "numFmt")) {
    const id = Number(attribute(attrs, "numFmtId"));
    const code = attribute(attrs, "formatCode") ?? "";
    // Quoted text, escaped characters, padding, and bracketed conditions or colors are formatting metadata.
    const tokens = code.replace(/"[^"]*"|[\\_*].|\[(?![ymd]+\])[^\]]*\]/gi, "");
    if (/[ymd]/i.test(tokens)) customFormats.add(id);
  }

  const cellFormats = elements(styles, "cellXfs").next().value?.[2] ?? "";
  return Array.from(elements(cellFormats, "xf"), ([, attrs]) => {
    const id = Number(attribute(attrs, "numFmtId"));
    return (id >= 14 && id <= 22) || (id >= 45 && id <= 47) || customFormats.has(id);
  });
}

function readSerialDate(value: string, epoch: number): string {
  const text = value.trim();
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(text)) return value;
  const day = Math.floor(Number(text));
  const date = new Date(epoch + day * 86_400_000);
  const year = date.getUTCFullYear();
  return year >= 0 && year <= 9999 ? date.toISOString().slice(0, 10) : value;
}

function readRows(xml: string, sharedStrings: string[], dateStyles: boolean[], epoch: number): string[][] {
  const rows: string[][] = [];
  let textLength = 0;
  let cellSlots = 0;
  for (const [, , row] of elements(xml, "row")) {
    if (row === undefined) continue;
    const cells: string[] = [];
    for (const [, attributes, body = ""] of elements(row, "c")) {
      const ref = attribute(attributes, "r");
      let column = cells.length;
      if (ref !== undefined) {
        const letters = ref.match(/^([A-Z]{1,3})[1-9]\d*$/)?.[1];
        if (!letters) invalidWorkbook();
        column = 0;
        for (const letter of letters) column = column * 26 + letter.charCodeAt(0) - 64;
        column--;
      }
      if (column >= 16384 || column < cells.length) invalidWorkbook();
      const type = attribute(attributes, "t");
      const value = decodeXml(elements(body, "v").next().value?.[2] ?? "");
      let cell = value;
      if (type === "inlineStr") cell = richText(body);
      if (type === "s") {
        const index = /^\d+$/.test(value) ? Number(value) : -1;
        if (index < 0 || index >= sharedStrings.length) invalidWorkbook();
        cell = sharedStrings[index];
      }
      const style = Number(attribute(attributes, "s") ?? "0");
      if ((type === undefined || type === "n") && dateStyles[style]) cell = readSerialDate(value, epoch);
      textLength += cell.length;
      cellSlots += column + 1 - cells.length;
      if (textLength > ZIP_LIMIT || cellSlots > ZIP_LIMIT / 4) {
        throw new Error("XLSX exceeds the worksheet expansion limit.");
      }
      while (cells.length < column) cells.push("");
      cells.push(cell);
    }
    rows.push(cells);
  }
  return rows;
}

function resolveWorkbookTarget(target: string): string | undefined {
  const path = target.startsWith("/") ? [] : ["xl"];
  for (const component of target.split("/")) {
    if (!component || component === ".") continue;
    if (component === "..") {
      if (!path.length) return undefined;
      path.pop();
    } else {
      path.push(component);
    }
  }
  return path.join("/");
}

export async function readXlsxRows(buffer: ArrayBuffer): Promise<string[][]> {
  const { entries, readXml } = readZipDirectory(buffer);
  const [workbook, relationships] = await Promise.all([
    readXml("xl/workbook.xml"),
    readXml("xl/_rels/workbook.xml.rels"),
  ]);
  const worksheets = new Map<string, string>();
  let stylesPath = "xl/styles.xml";
  let sharedPath = "xl/sharedStrings.xml";
  for (const [, attrs] of elements(relationships ?? "", "Relationship")) {
    const target = attribute(attrs, "Target");
    if (!target || attribute(attrs, "TargetMode") === "External") continue;
    const path = resolveWorkbookTarget(target);
    if (!path || !entries.has(path)) continue;
    const type = attribute(attrs, "Type")?.split("/").at(-1);
    const id = attribute(attrs, "Id");
    if (id && type === "worksheet") worksheets.set(id, path);
    if (type === "styles") stylesPath = path;
    if (type === "sharedStrings") sharedPath = path;
  }

  let worksheetPath: string | undefined;
  for (const [, attrs] of elements(workbook ?? "", "sheet")) {
    worksheetPath = worksheets.get(attribute(attrs, "[\\w.-]+:id") ?? "");
    if (worksheetPath) break;
  }
  const defaultWorksheet = "xl/worksheets/sheet1.xml";
  if (!worksheetPath && entries.has(defaultWorksheet)) worksheetPath = defaultWorksheet;
  worksheetPath ??= [...entries.keys()].filter((name) => /^xl\/worksheets\/[^/]+\.xml$/.test(name)).sort()[0];
  if (!worksheetPath) invalidWorkbook();

  const [worksheet, sharedXml, styles] = await Promise.all([
    readXml(worksheetPath), readXml(sharedPath), readXml(stylesPath),
  ]);
  if (!worksheet) invalidWorkbook();
  const sharedStrings = sharedXml
    ? Array.from(elements(sharedXml, "si"), (match) => richText(match[2] ?? ""))
    : [];
  const properties = elements(workbook ?? "", "workbookPr").next().value?.[1] ?? "";
  const uses1904 = /^(?:1|true)$/.test(attribute(properties, "date1904") ?? "");
  const epoch = uses1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 30);
  return readRows(worksheet, sharedStrings, readDateStyles(styles ?? ""), epoch);
}
