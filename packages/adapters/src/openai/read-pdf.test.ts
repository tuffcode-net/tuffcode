import { describe, expect, it } from 'vitest';
import { MAX_PDF_BYTES, extractPdfText, pdfToReadText } from './read-pdf.js';

const LF = String.fromCharCode(10);

/**
 * Builds a minimal valid one-page PDF around one content stream, with a real xref table
 * so pdf.js parses it without reconstruction. ASCII only, so one character is one byte.
 */
function buildPdf(contentStream: string): Buffer {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${contentStream.length} >>${LF}stream${LF}${contentStream}${LF}endstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let pdf = '%PDF-1.4' + LF;
  const offsets: number[] = [];
  for (const [index, body] of objects.entries()) {
    offsets.push(pdf.length);
    pdf += `${index + 1} 0 obj${LF}${body}${LF}endobj${LF}`;
  }
  const xrefStart = pdf.length;
  pdf += `xref${LF}0 ${objects.length + 1}${LF}`;
  pdf += '0000000000 65535 f ' + LF;
  for (const offset of offsets) {
    pdf += `${String(offset).padStart(10, '0')} 00000 n ` + LF;
  }
  pdf += `trailer${LF}<< /Size ${objects.length + 1} /Root 1 0 R >>${LF}`;
  pdf += `startxref${LF}${xrefStart}${LF}%%EOF${LF}`;
  return Buffer.from(pdf, 'latin1');
}

describe('extractPdfText', () => {
  it('extracts the text of a handcrafted one-page PDF through unpdf', async () => {
    const pdf = buildPdf(`BT /F1 24 Tf 72 720 Td (Hello PDF) Tj ET`);
    const extracted = await extractPdfText(pdf);
    expect(extracted).not.toBeNull();
    expect(extracted?.pages).toBe(1);
    expect(extracted?.lines.join(' ')).toContain('Hello PDF');
  });

  it('extracts text from two content lines onto two lines', async () => {
    const pdf = buildPdf(`BT /F1 12 Tf 72 720 Td (alpha) Tj ET${LF}BT /F1 12 Tf 72 700 Td (beta) Tj ET`);
    const extracted = await extractPdfText(pdf);
    expect(extracted?.pages).toBe(1);
    const text = extracted?.lines.join(String.fromCharCode(10)) ?? '';
    expect(text).toContain('alpha');
    expect(text).toContain('beta');
  });

  it('returns an empty lines array for a PDF whose pages carry no text', async () => {
    const pdf = buildPdf('1 0 0 1 72 720 cm');
    const extracted = await extractPdfText(pdf);
    expect(extracted?.pages).toBe(1);
    expect(extracted?.lines).toEqual([]);
  });

  it('returns null for an oversized input without extracting', async () => {
    const oversized = Buffer.alloc(MAX_PDF_BYTES + 1, 0x25);
    expect(await extractPdfText(oversized)).toBeNull();
  });
});

describe('pdfToReadText', () => {
  it('joins the extracted lines for the read tool', async () => {
    const pdf = buildPdf(`BT /F1 24 Tf 72 720 Td (Hello PDF) Tj ET`);
    const text = await pdfToReadText(pdf);
    expect(text).toContain('Hello PDF');
  });

  it('says honestly when a PDF has no extractable text', async () => {
    const pdf = buildPdf('1 0 0 1 72 720 cm');
    const text = await pdfToReadText(pdf);
    expect(text).toBe('[no extractable text in 1 page; the PDF is likely scanned]');
  });

  it('returns null for an oversized input so the caller fails', async () => {
    const oversized = Buffer.alloc(MAX_PDF_BYTES + 1, 0x25);
    expect(await pdfToReadText(oversized)).toBeNull();
  });
});
