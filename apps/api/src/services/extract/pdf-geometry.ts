import { badRequest } from '../../lib/errors.js';

export interface PdfTextItem {
  /** Text content of the item. */
  text: string;
  /**
   * Bounding box in native PDF coordinate space: [x1, y1, x2, y2].
   * - Origin (0, 0) is at the bottom-left corner of the page.
   * - x1: minimum X (left edge)
   * - y1: minimum Y (bottom edge)
   * - x2: maximum X (right edge)
   * - y2: maximum Y (top edge)
   * - Units: standard PDF user points (1/72 inch).
   * - Guarantees: x1 <= x2 and y1 <= y2.
   */
  bbox: [number, number, number, number];
  /** Text baseline origin X in native PDF points. */
  x: number;
  /** Text baseline origin Y in native PDF points. */
  y: number;
  /** Width of the text item in points. */
  width: number;
  /** Height / nominal font line-span in points. */
  height: number;
  /** Distance from the top edge of the page to the top of the bounding box (points). */
  top: number;
  /** Distance from the top edge of the page to the bottom of the bounding box (points). */
  bottom: number;
  /** Font name or identifier reported by the PDF engine. */
  fontName: string;
  /** Approximate font size in points derived from the transformation matrix. */
  fontSize: number;
  /** Text rotation angle in degrees clockwise/counter-clockwise normalized to [0, 360). */
  rotation: number;
  /** 0-based reading-order sequence index within the page. */
  index: number;
  /** Reading direction ('ltr' or 'rtl'). */
  direction: 'ltr' | 'rtl';
  /** True if the PDF engine signaled an end of line after this item. */
  hasEol: boolean;
}

export interface PdfPageGeometry {
  /** 1-based page number. */
  page: number;
  /** Page width in PDF user points. */
  width: number;
  /** Page height in PDF user points. */
  height: number;
  /** Page rotation angle in degrees (0, 90, 180, 270). */
  rotation: number;
  /** Extracted text items with geometry. */
  items: PdfTextItem[];
}

export interface ReadPdfGeometryOptions {
  /** Specific 1-based page numbers to extract. When omitted, all pages are extracted. */
  pages?: number[];
  /** Whether to include empty or pure whitespace text items. Default: false. */
  includeWhitespaceOnly?: boolean;
}

/** Round float to 3 decimal places to eliminate floating point noise. */
function round3(num: number): number {
  return Math.round(num * 1000) / 1000;
}

/**
 * Extracts selectable text items from a PDF buffer while strictly preserving
 * geometric positions, bounding boxes, font dimensions, and reading order.
 *
 * Coordinate Convention:
 * - Native PDF coordinates: Origin (0,0) is at the BOTTOM-LEFT of the page.
 *   X increases to the right; Y increases upwards.
 *   bbox = [x1, y1, x2, y2] where x1 <= x2 and y1 <= y2.
 * - Screen / Top-Down offsets: `top` and `bottom` measure distance from the
 *   TOP edge of the page (top = pageHeight - y2; bottom = pageHeight - y1).
 */
export async function readPdfGeometry(
  buffer: Buffer | Uint8Array,
  options: ReadPdfGeometryOptions = {},
): Promise<PdfPageGeometry[]> {
  if (!buffer || buffer.length === 0) {
    throw badRequest('Empty or missing PDF buffer');
  }

  let pdfjs: typeof import('pdfjs-dist/legacy/build/pdf.mjs');
  try {
    pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  } catch (err) {
    throw new Error(`Failed to load PDF engine: ${(err as Error).message}`);
  }

  let doc: any;
  try {
    doc = await pdfjs.getDocument({
      data: new Uint8Array(buffer),
      useSystemFonts: true,
      isEvalSupported: false,
      disableFontFace: true,
    }).promise;
  } catch (err) {
    throw badRequest(`Invalid or corrupt PDF document: ${(err as Error).message}`);
  }

  try {
    const pageCount = doc.numPages;
    const requestedPages = options.pages
      ? options.pages.filter((p) => Number.isInteger(p) && p >= 1 && p <= pageCount)
      : Array.from({ length: pageCount }, (_, i) => i + 1);

    const results: PdfPageGeometry[] = [];

    for (const pageNum of requestedPages) {
      const page = await doc.getPage(pageNum);
      const viewport = page.getViewport({ scale: 1.0 });
      const pageWidth = round3(viewport.width);
      const pageHeight = round3(viewport.height);
      const pageRotation = viewport.rotation || 0;

      const textContent = await page.getTextContent();
      const items: PdfTextItem[] = [];

      for (const rawItem of textContent.items) {
        if (!('str' in rawItem)) continue;
        const textStr = rawItem.str;
        const isWhitespaceOnly = !textStr.trim();

        if (isWhitespaceOnly && !options.includeWhitespaceOnly) {
          continue;
        }

        const transform = rawItem.transform as number[];
        const a = transform[0] ?? 0;
        const b = transform[1] ?? 0;
        const c = transform[2] ?? 0;
        const d = transform[3] ?? 0;
        const x = transform[4] ?? 0;
        const y = transform[5] ?? 0;

        const scaleX = Math.hypot(a, b);
        const scaleY = Math.hypot(c, d);
        const fontSize = round3(scaleY);

        // Rotation angle derived from transformation matrix
        const rotationRad = Math.atan2(b, a);
        let rotationDeg = Math.round((rotationRad * 180) / Math.PI);
        if (rotationDeg < 0) rotationDeg += 360;
        if (rotationDeg === 360) rotationDeg = 0;

        const width = round3(rawItem.width ?? 0);
        const height = round3(rawItem.height > 0 ? rawItem.height : scaleY);

        // Direction unit vectors
        const ux = scaleX > 0 ? a / scaleX : 1;
        const uy = scaleX > 0 ? b / scaleX : 0;
        const vx = scaleY > 0 ? c / scaleY : 0;
        const vy = scaleY > 0 ? d / scaleY : 1;

        // 4 corners of text bounding box in native PDF coordinates
        // Baseline origin (p0), end of baseline (p1), top-right (p2), top-left (p3)
        const p0x = x;
        const p0y = y;
        const p1x = x + width * ux;
        const p1y = y + width * uy;
        const p2x = p1x + height * vx;
        const p2y = p1y + height * vy;
        const p3x = p0x + height * vx;
        const p3y = p0y + height * vy;

        const minX = Math.min(p0x, p1x, p2x, p3x);
        const maxX = Math.max(p0x, p1x, p2x, p3x);
        const minY = Math.min(p0y, p1y, p2y, p3y);
        const maxY = Math.max(p0y, p1y, p2y, p3y);

        const bbox: [number, number, number, number] = [
          round3(minX),
          round3(minY),
          round3(maxX),
          round3(maxY),
        ];

        const top = round3(pageHeight - maxY);
        const bottom = round3(pageHeight - minY);

        items.push({
          text: textStr,
          bbox,
          x: round3(x),
          y: round3(y),
          width,
          height,
          top,
          bottom,
          fontName: rawItem.fontName || '',
          fontSize,
          rotation: rotationDeg,
          index: items.length,
          direction: rawItem.dir === 'rtl' ? 'rtl' : 'ltr',
          hasEol: Boolean(rawItem.hasEOL),
        });
      }

      results.push({
        page: pageNum,
        width: pageWidth,
        height: pageHeight,
        rotation: pageRotation,
        items,
      });

      page.cleanup();
    }

    return results;
  } finally {
    await doc.destroy();
  }
}
