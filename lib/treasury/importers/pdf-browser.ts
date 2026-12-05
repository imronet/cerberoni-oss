"use client";

// 100% browser-side PDF decryption and (x, y) text extraction using pdfjs-dist.
// Raw PDF bytes and user passwords (cedula) stay strictly in browser RAM and never leave the device.

import { toStatementPdfItem } from "./pdf-reader.ts";
import type { PdfTextItem } from "./types.ts";

export type PdfPasswordReason = "NEED_PASSWORD" | "INCORRECT_PASSWORD";

export class PdfPasswordRequiredError extends Error {
  readonly reason: PdfPasswordReason;
  constructor(reason: PdfPasswordReason) {
    super(reason === "INCORRECT_PASSWORD" ? "Incorrect PDF password." : "PDF password required.");
    this.name = "PdfPasswordRequiredError";
    this.reason = reason;
  }
}

let workerConfigured = false;

export async function extractPdfTextItemsInBrowser(
  bytes: Uint8Array,
  password?: string,
): Promise<PdfTextItem[]> {
  const pdfjs = await import("pdfjs-dist");
  if (!workerConfigured) {
    pdfjs.GlobalWorkerOptions.workerSrc = new URL(
      "pdfjs-dist/build/pdf.worker.min.mjs",
      import.meta.url,
    ).toString();
    workerConfigured = true;
  }

  // Copy bytes because pdf.js transfers the underlying ArrayBuffer to the Web Worker.
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);

  const loadingTask = pdfjs.getDocument({
    data: copy,
    password: password || undefined,
    useSystemFonts: false,
  });

  try {
    const doc = await loadingTask.promise;
    const items: PdfTextItem[] = [];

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
  } catch (err: unknown) {
    const maybe = err as { name?: string; code?: number };
    if (maybe?.name === "PasswordException") {
      // pdf.js PasswordResponses: NEED_PASSWORD = 1, INCORRECT_PASSWORD = 2.
      throw new PdfPasswordRequiredError(maybe.code === 2 ? "INCORRECT_PASSWORD" : "NEED_PASSWORD");
    }
    throw err;
  } finally {
    await loadingTask.destroy();
  }
}
