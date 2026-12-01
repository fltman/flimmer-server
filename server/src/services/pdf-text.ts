
/** True if the buffer starts with the PDF magic bytes (`%PDF-`). */
export function isPdf(buffer: Buffer): boolean {
  return buffer.length >= 5 && buffer.subarray(0, 5).toString('latin1') === '%PDF-';
}

/**
 * Extracts the text layer of a PDF (scanned PDFs without one yield ''). Throws on invalid PDFs.
 * `pageMarkers: false` drops pdf-parse's `-- n of m --` page separators.
 */
export async function extractPdfText(buffer: Buffer, { pageMarkers = true } = {}): Promise<string> {
  // Loaded on first use: pdf-parse pulls in pdfjs and its optional canvas (@napi-rs/canvas),
  // which the server should be able to start without.
  const { PDFParse } = await import('pdf-parse');
  const parser = new PDFParse({ data: new Uint8Array(buffer) });
  try {
    const result = await parser.getText(pageMarkers ? undefined : { pageJoiner: '' });
    return (result.text ?? '').trim();
  } finally {
    // Best-effort cleanup — pdfjs keeps the doc worker alive otherwise
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await (parser as any).destroy?.();
    } catch {
      /* ignore */
    }
  }
}
