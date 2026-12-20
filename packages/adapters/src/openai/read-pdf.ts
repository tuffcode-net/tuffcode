/** Extracted PDF text, one entry per extracted line, plus the page count. */
export interface PdfText {
  lines: string[];
  pages: number;
}

/** PDFs above this size are refused before the extractor runs. */
export const MAX_PDF_BYTES = 20 * 1024 * 1024;

/**
 * Extracts text per page with unpdf, a pure JS build of pdf.js. Returns null for an
 * oversized input so the caller refuses it without ever loading the extractor. A PDF
 * with no extractable text (scanned pages) returns its page count with an empty lines
 * array; there is no fake fallback text.
 */
export async function extractPdfText(bytes: Buffer): Promise<PdfText | null> {
  if (bytes.length > MAX_PDF_BYTES) return null;
  // Loaded lazily so a turn that never reads a PDF never parses the pdf.js build.
  const { extractText } = await import('unpdf');
  const { totalPages, text } = await extractText(new Uint8Array(bytes), { mergePages: false });
  const lines: string[] = [];
  for (const page of text) {
    const pageLines = page.split(/\r?\n/);
    while (pageLines.length > 0 && pageLines[pageLines.length - 1] === '') pageLines.pop();
    lines.push(...pageLines);
  }
  return { lines, pages: totalPages };
}

/**
 * The text the harness read tool shows for one PDF: the extracted lines, or one notice
 * line for a PDF whose pages carry no text. Null means the caller must fail: the file
 * is oversized, or the extractor read no document at all.
 */
export async function pdfToReadText(bytes: Buffer): Promise<string | null> {
  const extracted = await extractPdfText(bytes);
  if (extracted === null) return null;
  if (extracted.lines.length === 0) {
    const noun = extracted.pages === 1 ? 'page' : 'pages';
    return `[no extractable text in ${extracted.pages} ${noun}; the PDF is likely scanned]`;
  }
  return extracted.lines.join(String.fromCharCode(10));
}
