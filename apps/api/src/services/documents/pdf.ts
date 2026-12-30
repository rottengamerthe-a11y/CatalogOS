import { badRequest } from '../../lib/errors.js';

export interface PdfMetadata {
  pages: number;
  hasText: boolean;
  warnings: string[];
}

export async function readPdfMetadata(buffer: Buffer): Promise<PdfMetadata> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  let doc: Awaited<ReturnType<typeof pdfjs.getDocument>['promise']> | null = null;
  try {
    doc = await pdfjs.getDocument({
      data: new Uint8Array(buffer),
      useSystemFonts: true,
      isEvalSupported: false,
      disableFontFace: true,
    }).promise;

    if (!doc.numPages) throw badRequest('The PDF contains no pages');

    let hasText = false;
    try {
      const page = await doc.getPage(1);
      const content = await page.getTextContent();
      hasText = content.items.some((item) => 'str' in item && item.str.trim().length > 0);
      page.cleanup();
    } catch {
      // Page one may use an unsupported font or image-only content. The document is
      // still valid; the warning below tells the user OCR may be required.
    }

    const warnings = hasText ? [] : ['No selectable text was found on the first page; OCR may be required'];
    return { pages: doc.numPages, hasText, warnings };
  } catch (error) {
    if (error instanceof Error && /password/i.test(`${error.name} ${error.message}`)) {
      throw badRequest('This PDF is password-protected');
    }
    if (error instanceof Error && error.message === 'The PDF contains no pages') throw error;
    throw badRequest('The PDF is malformed or cannot be read');
  } finally {
    if (doc) await doc.destroy().catch(() => undefined);
  }
}
