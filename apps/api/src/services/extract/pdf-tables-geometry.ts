import type { PdfPageGeometry, PdfTextItem } from './pdf-geometry.js';

/**
 * Reconstructed cell within a table row.
 */
export interface TableCell {
  /** 0-based column index in the table region. */
  columnIndex: number;
  /** Reconstructed text inside this cell (joined left-to-right). */
  text: string;
  /**
   * Bounding box of the cell in native PDF points: [x1, y1, x2, y2].
   * Origin (0,0) is bottom-left of the page.
   */
  bbox: [number, number, number, number];
  /** Distance from the top of the page to the top of the cell bounding box. */
  top: number;
  /** Distance from the top of the page to the bottom of the cell bounding box. */
  bottom: number;
  /** 0-based indices of the source PdfTextItem objects that contributed to this cell. */
  itemIndices: number[];
  /** Approximate font size in points. */
  fontSize: number;
  /** Number of columns this cell spans horizontally (1 for standard single cells). */
  colSpan: number;
}

/**
 * Reconstructed row within a table region.
 */
export interface TableRow {
  /** 0-based row index within this table region (top-to-bottom). */
  rowIndex: number;
  /**
   * Bounding box of the entire row in native PDF points: [x1, y1, x2, y2].
   */
  bbox: [number, number, number, number];
  /** Top-down vertical offsets in points. */
  top: number;
  bottom: number;
  /** Approximate baseline Y in native PDF coordinates. */
  baselineY: number;
  /** Reconstructed cells in left-to-right column order. */
  cells: TableCell[];
  /** True if this row is identified as a candidate table header row. */
  isHeaderCandidate: boolean;
  /** Diagnostic confidence for header classification [0, 1]. */
  headerConfidence: number;
}

/**
 * Detected column boundary within a table region.
 */
export interface TableColumnBoundary {
  /** 0-based column index. */
  index: number;
  /** Leftmost X coordinate of text items in this column. */
  minX: number;
  /** Rightmost X coordinate of text items in this column. */
  maxX: number;
  /** Left boundary including gutter margin. */
  boundaryLeft: number;
  /** Right boundary including gutter margin. */
  boundaryRight: number;
}

/**
 * Reconstructed table region on a PDF page.
 */
export interface TableRegion {
  /** 1-based page number. */
  page: number;
  /** 0-based index of this table region on the page. */
  tableIndex: number;
  /**
   * Bounding box of the entire table region in native PDF points: [x1, y1, x2, y2].
   */
  bbox: [number, number, number, number];
  /** Top-down vertical offsets in points. */
  top: number;
  bottom: number;
  /** Detected column boundaries in left-to-right order. */
  columns: TableColumnBoundary[];
  /** Reconstructed rows in top-to-bottom order. */
  rows: TableRow[];
  /** Indices of rows flagged as header candidates. */
  headerRowIndices: number[];
  /** All source item indices that contributed to this table. */
  sourceItemIndices: number[];
  /** Items within or near the table region that could not be cleanly assigned to a cell. */
  unassignedItems: {
    itemIndex: number;
    text: string;
    bbox: [number, number, number, number];
    reason: string;
  }[];
  /** Associated model/section banners identified near or associated with this table. */
  associatedBanners?: {
    text: string;
    bbox: [number, number, number, number];
    itemIndices: number[];
  }[];
  /** Geometric quality / confidence score for this table [0, 1]. */
  confidence: number;
  /** Diagnostic warnings encountered during table reconstruction. */
  warnings: string[];
}

export interface ReconstructTablesOptions {
  /** Vertical tolerance (points) for clustering items into the same line row. Default: 3.5 */
  verticalTolerance?: number;
  /** Minimum number of rows required to form a table region. Default: 2 */
  minRows?: number;
  /** Minimum number of columns required to form a table region. Default: 2 */
  minColumns?: number;
  /** Minimum column gutter gap (points) between adjacent columns. Default: 6.0 */
  minColumnGap?: number;
  /** Minimum horizontal gutter gap (points) to consider separating parallel tables. Default: 18.0 */
  minHorizontalGutter?: number;
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

interface RawLineRow {
  baselineY: number;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  top: number;
  bottom: number;
  items: PdfTextItem[];
}

/**
 * 3.A Row Clustering
 * Groups text items into rows based on vertical proximity and baseline overlap.
 */
export function clusterRows(
  items: PdfTextItem[],
  verticalTolerance = 3.5,
): RawLineRow[] {
  if (items.length === 0) return [];

  // Sort top-to-bottom by baseline Y (descending in PDF native coordinates), then left-to-right by X
  const sorted = [...items].sort((a, b) => {
    const diffY = b.y - a.y;
    if (Math.abs(diffY) > 0.5) return diffY;
    return a.x - b.x;
  });

  const rows: RawLineRow[] = [];

  for (const item of sorted) {
    let matchedRow: RawLineRow | null = null;
    let minDiff = Infinity;

    for (const r of rows) {
      const diffY = Math.abs(r.baselineY - item.y);
      if (diffY <= verticalTolerance && diffY < minDiff) {
        minDiff = diffY;
        matchedRow = r;
      }
    }

    if (matchedRow) {
      matchedRow.items.push(item);
      matchedRow.x1 = Math.min(matchedRow.x1, item.bbox[0]);
      matchedRow.y1 = Math.min(matchedRow.y1, item.bbox[1]);
      matchedRow.x2 = Math.max(matchedRow.x2, item.bbox[2]);
      matchedRow.y2 = Math.max(matchedRow.y2, item.bbox[3]);
      matchedRow.top = Math.min(matchedRow.top, item.top);
      matchedRow.bottom = Math.max(matchedRow.bottom, item.bottom);
    } else {
      rows.push({
        baselineY: item.y,
        x1: item.bbox[0],
        y1: item.bbox[1],
        x2: item.bbox[2],
        y2: item.bbox[3],
        top: item.top,
        bottom: item.bottom,
        items: [item],
      });
    }
  }

  // Sort rows top-to-bottom by descending baseline Y (higher Y is higher on page in native PDF coordinates),
  // then left-to-right by X coordinate (x1) for rows with identical baseline
  rows.sort((a, b) => {
    const diffY = b.baselineY - a.baselineY;
    if (Math.abs(diffY) > 0.001) return diffY;
    return a.x1 - b.x1;
  });
  for (const r of rows) {
    r.items.sort((a, b) => a.bbox[0] - b.bbox[0]);
  }

  return rows;
}

/**
 * Merges horizontally contiguous or near-contiguous text fragments within a row.
 * Prevents fragmented SKU tokens or words (e.g. "XT2N" + "" + "015AFF000XXX")
 * from registering as separate column anchors.
 */
const STANDALONE_CATALOG_CODE_PATTERN =
  /^(?:\d{3}\s\d{2,3}|\d\s\d{3}\s\d{2}|[A-Z]{2,5}\d{4,10}(?:-[A-Z0-9]+)?|\d{4,6}[A-Z]\d{0,3})$/i;

const PAIRED_CATALOG_SKU_PATTERN = /^(\d{3}\s\d{3})\s+(\d{3}\s\d{3})$/;

/**
 * Splits a single wide horizontal PdfTextItem that PDF.js coalesced from two
 * adjacent 6-digit catalog-code columns (e.g. "420 040 420 050") into two
 * separate items with proportional bounding boxes.
 */
export function splitPairedSkuTextItems(items: PdfTextItem[]): PdfTextItem[] {
  const result: PdfTextItem[] = [];
  for (const item of items) {
    const trimmed = item.text.trim();
    const match = PAIRED_CATALOG_SKU_PATTERN.exec(trimmed);
    if (
      match &&
      item.rotation === 0 &&
      item.direction !== 'rtl' &&
      item.width >= 50 &&
      item.width <= 140
    ) {
      const leftText = match[1]!;
      const rightText = match[2]!;
      const x1 = item.bbox[0];
      const x2 = item.bbox[2];
      const totalW = x2 - x1;
      const leftW = round3(totalW * 0.46);
      const rightX = round3(x1 + totalW * 0.54);
      const rightW = round3(x2 - rightX);

      result.push({
        ...item,
        text: leftText,
        x: round3(x1),
        width: leftW,
        bbox: [round3(x1), item.bbox[1], round3(x1 + leftW), item.bbox[3]],
      });
      result.push({
        ...item,
        text: rightText,
        x: rightX,
        width: rightW,
        bbox: [rightX, item.bbox[1], round3(x2), item.bbox[3]],
      });
    } else {
      result.push(item);
    }
  }
  return result;
}

function mergeContiguousRowItems(
  items: PdfTextItem[],
  maxGap = 6.0,
): {
  text: string;
  bbox: [number, number, number, number];
  fontSize: number;
  y: number;
  items: PdfTextItem[];
}[] {
  if (items.length === 0) return [];
  const sorted = [...items].sort((a, b) => a.bbox[0] - b.bbox[0]);
  const merged: {
    text: string;
    bbox: [number, number, number, number];
    fontSize: number;
    y: number;
    items: PdfTextItem[];
  }[] = [];

  for (const item of sorted) {
    const prev = merged[merged.length - 1];
    if (prev) {
      const gap = item.bbox[0] - prev.bbox[2];
      const crossesCatalogBoundary =
        gap >= 3.0 &&
        (STANDALONE_CATALOG_CODE_PATTERN.test(prev.text.trim()) ||
          STANDALONE_CATALOG_CODE_PATTERN.test(item.text.trim()));
      // Merge if touching or separated by normal intra-word/small spacing (< maxGap)
      // unless a >= 3.0 pt gutter separates a standalone catalog code from an adjacent cell.
      if (gap <= maxGap && gap >= -2.0 && !crossesCatalogBoundary) {
        prev.text += (gap > 0.8 ? ' ' : '') + item.text;
        prev.bbox[2] = Math.max(prev.bbox[2], item.bbox[2]);
        prev.bbox[3] = Math.max(prev.bbox[3], item.bbox[3]);
        prev.fontSize = Math.max(prev.fontSize, item.fontSize);
        prev.items.push(item);
        continue;
      }
    }
    merged.push({
      text: item.text,
      bbox: [...item.bbox],
      fontSize: item.fontSize,
      y: item.y,
      items: [item],
    });
  }
  return merged;
}

/**
 * 3.B Column Detection
 * Discovers candidate column anchors and gutter boundaries for a collection of table items.
 * Uses left-edge (anchor) clustering and vertical whitespace gutter analysis.
 */
export function detectColumns(
  items: PdfTextItem[],
  minColumnGap = 6.0,
): TableColumnBoundary[] {
  if (items.length === 0) return [];

  // Group items by row baseline (or Y coordinate) to merge contiguous text fragments
  const byY = new Map<number, PdfTextItem[]>();
  for (const it of items) {
    const key = Math.round(it.y * 2) / 2; // 0.5 pt vertical binning
    if (!byY.has(key)) byY.set(key, []);
    byY.get(key)!.push(it);
  }

  const mergedRowItems: {
    text: string;
    bbox: [number, number, number, number];
    fontSize: number;
    y: number;
    items: PdfTextItem[];
  }[] = [];
  for (const rowItems of byY.values()) {
    mergedRowItems.push(...mergeContiguousRowItems(rowItems, minColumnGap));
  }

  // Filter out wide spanning elements (items that span > 65% of the overall width)
  const totalMinX = Math.min(...items.map((i) => i.bbox[0]));
  const totalMaxX = Math.max(...items.map((i) => i.bbox[2]));
  const totalWidth = totalMaxX - totalMinX;

  const nonSpanning = mergedRowItems.filter((it) => {
    const width = it.bbox[2] - it.bbox[0];
    if (totalWidth > 120 && width > totalWidth * 0.65) return false;
    return true;
  });

  const workingSet = nonSpanning.length >= 2 ? nonSpanning : mergedRowItems;

  // Cluster left edges (x1) of items into candidate column anchors
  const sortedByX = [...workingSet].sort((a, b) => a.bbox[0] - b.bbox[0]);
  const anchors: {
    anchorX: number;
    minX: number;
    maxX: number;
    items: typeof mergedRowItems;
  }[] = [];

  for (const it of sortedByX) {
    const x1 = it.bbox[0];
    const matched = anchors.find((a) => Math.abs(a.anchorX - x1) <= 7.0);
    if (matched) {
      matched.items.push(it);
      matched.anchorX =
        matched.items.reduce((sum, i) => sum + i.bbox[0], 0) /
        matched.items.length;
      matched.minX = Math.min(matched.minX, x1);
      matched.maxX = Math.max(matched.maxX, it.bbox[2]);
    } else {
      anchors.push({
        anchorX: x1,
        minX: x1,
        maxX: it.bbox[2],
        items: [it],
      });
    }
  }

  // Filter anchors: must have multiple items or table has few columns (<= 3)
  const significant = anchors.filter(
    (a) => a.items.length >= 2 || anchors.length <= 3,
  );
  const activeAnchors = significant.length >= 2 ? significant : anchors;
  activeAnchors.sort((a, b) => a.anchorX - b.anchorX);

  // Merge anchors closer than minColumnGap + 4.0 pt
  const mergedAnchors: typeof anchors = [];
  for (const a of activeAnchors) {
    const prev = mergedAnchors[mergedAnchors.length - 1];
    if (prev && a.anchorX - prev.anchorX < minColumnGap + 6.0) {
      prev.items.push(...a.items);
      prev.anchorX =
        prev.items.reduce((sum, i) => sum + i.bbox[0], 0) / prev.items.length;
      prev.maxX = Math.max(prev.maxX, a.maxX);
    } else {
      mergedAnchors.push({ ...a });
    }
  }

  // Filter isolated margin sidebars: leading anchor with very low count and wide gap to table
  const maxAnchorCount = Math.max(
    ...mergedAnchors.map((a) => a.items.length),
    1,
  );
  const tableAnchors = mergedAnchors.filter((a, idx) => {
    if (mergedAnchors.length <= 2) return true;
    const next = mergedAnchors[idx + 1];
    if (idx === 0 && next) {
      // Exclude items that bridge across into next anchor when measuring gutter
      const nonBridgingItems = a.items.filter(
        (it) => it.bbox[2] <= next.anchorX - 5.0,
      );
      const typicalMax =
        nonBridgingItems.length > 0
          ? nonBridgingItems.map((it) => it.bbox[2]).sort((x, y) => x - y)[
              Math.floor(nonBridgingItems.length / 2)
            ]!
          : a.minX + 20;
      const gapToNext = next.minX - typicalMax;

      // In tables with multiple rows, an anchor separated by a wide gutter is an isolated sidebar or callout:
      // 1. Single-item callout separated by a wide gutter (>= 30 pt)
      // 2. Narrative text where items are long prose sentences (> 30 chars or > 120 pt wide)
      // 3. Sparse sidebar with low relative occupancy (<= 25%)
      const nonBridgingCount = nonBridgingItems.length;
      const isSingleCallout = nonBridgingCount === 1 && gapToNext >= 30.0;
      const isNarrativeProse =
        nonBridgingItems.length > 0 &&
        nonBridgingItems.every(
          (it) =>
            it.text.trim().length > 30 ||
            (it.bbox[2] - it.bbox[0] > 120 && it.text.includes(' ')),
        ) &&
        gapToNext >= 30.0;
      const isSparseSidebar =
        maxAnchorCount >= 5 &&
        nonBridgingCount <= Math.max(2, Math.floor(maxAnchorCount * 0.25)) &&
        gapToNext > 15.0;

      if (isSingleCallout || isNarrativeProse || isSparseSidebar) {
        return false;
      }
    }
    return true;
  });

  // Conditioned horizontal containment merging (Phase 2.15.13.2):
  // Merge a nested header/icon-only anchor B into A iff ALL hold:
  // 1. A has an established body/data span [bodyMinX, bodyMaxX] (excluding wide spanning headers)
  //    and B's [minX, maxX] is horizontally contained inside A's body span (<= 1.0 pt tolerance).
  // 2. B is header/icon-only (zero exclusive body/data items below the top header band).
  // 3. A and B have zero same-row physical-item co-occurrence.
  const allWorkingYs = [...new Set(workingSet.map((it) => Math.round(it.y * 2) / 2))].sort(
    (a, b) => b - a,
  );
  const itemsPerY = new Map<number, number>();
  for (const it of workingSet) {
    const yk = Math.round(it.y * 2) / 2;
    itemsPerY.set(yk, (itemsPerY.get(yk) ?? 0) + 1);
  }
  const hasDataToken = (t: string) => /\d/.test(t);
  const firstBodyYIdx = allWorkingYs.findIndex((yk, idx) => {
    if (idx === 0 && allWorkingYs.length >= 3) return false;
    const rowIts = workingSet.filter((it) => Math.round(it.y * 2) / 2 === yk);
    return rowIts.length >= 2 && rowIts.some((it) => hasDataToken(it.text));
  });
  const headerTopYCutoff =
    firstBodyYIdx > 0 ? allWorkingYs[firstBodyYIdx]! : Number.POSITIVE_INFINITY;

  const isWideSpanningItem = (it: (typeof workingSet)[number]) => {
    const w = it.bbox[2] - it.bbox[0];
    const yk = Math.round(it.y * 2) / 2;
    const rowCnt = itemsPerY.get(yk) ?? 1;
    return (
      rowCnt === 1 ||
      (totalWidth > 180 && w > totalWidth * 0.45) ||
      (w > 120 && it.text.includes(' '))
    );
  };

  const getBodyItems = (a: (typeof tableAnchors)[number]) =>
    a.items.filter((it) => {
      if (isWideSpanningItem(it)) return false;
      const yk = Math.round(it.y * 2) / 2;
      if (firstBodyYIdx > 0) {
        return yk <= headerTopYCutoff;
      }
      return true;
    });

  const absorbed = new Set<number>();
  for (let i = 0; i < tableAnchors.length; i++) {
    if (absorbed.has(i)) continue;
    const anchorA = tableAnchors[i]!;
    const bodyA = getBodyItems(anchorA);
    if (bodyA.length < 2) continue;

    const bodyMinX = Math.min(...bodyA.map((it) => it.bbox[0]));
    const bodyMaxX = Math.max(...bodyA.map((it) => it.bbox[2]));
    const yKeysA = new Set(anchorA.items.map((it) => Math.round(it.y * 2) / 2));

    for (let j = 0; j < tableAnchors.length; j++) {
      if (i === j || absorbed.has(j)) continue;
      const anchorB = tableAnchors[j]!;

      // Condition 1: B's [minX, maxX] contained inside A's body span [bodyMinX, bodyMaxX]
      if (anchorB.minX < bodyMinX - 1.0 || anchorB.maxX > bodyMaxX + 1.0) {
        continue;
      }

      // Condition 2: B is header/icon-only (zero body/data items below top header band)
      const bodyB = getBodyItems(anchorB);
      if (bodyB.length > 0) {
        continue;
      }

      // Condition 3: Zero same-row physical-item co-occurrence between A and B
      const yKeysB = new Set(anchorB.items.map((it) => Math.round(it.y * 2) / 2));
      let hasCoOccurrence = false;
      for (const yk of yKeysB) {
        if (yKeysA.has(yk)) {
          hasCoOccurrence = true;
          break;
        }
      }
      if (hasCoOccurrence) {
        continue;
      }

      // Merge B into A
      anchorA.items.push(...anchorB.items);
      for (const yk of yKeysB) yKeysA.add(yk);
      anchorA.minX = Math.min(anchorA.minX, anchorB.minX);
      anchorA.maxX = Math.max(anchorA.maxX, anchorB.maxX);
      absorbed.add(j);
    }
  }

  const finalAnchors = tableAnchors
    .filter((_, idx) => !absorbed.has(idx))
    .sort((a, b) => a.anchorX - b.anchorX);

  // Compute symmetric, non-overlapping boundary limits midway through gutters (Phase 2.15.13.2)
  const typicalMaxXs = finalAnchors.map((curr, i) => {
    const next = finalAnchors[i + 1];
    const nonOverlapping = curr.items.filter(
      (it) => !next || it.bbox[2] <= next.anchorX,
    );
    return nonOverlapping.length > 0
      ? Math.max(...nonOverlapping.map((it) => it.bbox[2]))
      : curr.maxX;
  });

  const sharedBoundaries: number[] = [];
  for (let i = 0; i < finalAnchors.length - 1; i++) {
    const curr = finalAnchors[i]!;
    const next = finalAnchors[i + 1]!;
    const currTypMax = typicalMaxXs[i]!;
    let mid: number;
    if (curr.anchorX < next.anchorX) {
      if (currTypMax < next.anchorX) {
        mid = round3((currTypMax + next.anchorX) / 2);
      } else {
        mid = round3((curr.anchorX + next.anchorX) / 2);
      }
      // Guarantee strictly inside (curr.anchorX, next.anchorX)
      const eps = Math.min(0.01, (next.anchorX - curr.anchorX) / 4);
      mid = round3(Math.max(curr.anchorX + eps, Math.min(next.anchorX - eps, mid)));
    } else {
      mid = round3(curr.anchorX);
    }
    sharedBoundaries.push(mid);
  }

  const columns: TableColumnBoundary[] = [];
  for (let i = 0; i < finalAnchors.length; i++) {
    const curr = finalAnchors[i]!;
    const prevBoundary = i > 0 ? sharedBoundaries[i - 1]! : undefined;
    const nextBoundary =
      i < finalAnchors.length - 1 ? sharedBoundaries[i]! : undefined;

    let boundaryLeft =
      prevBoundary !== undefined
        ? prevBoundary
        : round3(Math.max(0, curr.anchorX - 10));
    let boundaryRight =
      nextBoundary !== undefined
        ? nextBoundary
        : round3(Math.max(curr.maxX + 10, boundaryLeft + 1));

    if (prevBoundary === undefined && nextBoundary !== undefined && boundaryLeft >= boundaryRight) {
      boundaryLeft = round3(Math.max(0, boundaryRight - 10));
    }

    columns.push({
      index: i,
      minX: round3(curr.minX),
      maxX: round3(typicalMaxXs[i]!),
      boundaryLeft,
      boundaryRight,
    });
  }

  return columns;
}

/**
 * Merges adjacent complementary rows caused by vertical baseline micro-jitter.
 * Only merges when:
 * 1. The baseline difference between the two rows is <= 5.0 pt and < 60% of median row pitch.
 * 2. There is ZERO column collision (no column has non-empty text in both rows).
 * 3. Both rows have at least one populated cell.
 */
export function mergeComplementaryJitterRows(
  rows: TableRow[],
  columns: TableColumnBoundary[],
): TableRow[] {
  if (rows.length <= 1) return rows;

  const baselineGaps: number[] = [];
  for (let i = 1; i < rows.length; i++) {
    const d = Math.abs(rows[i - 1]!.baselineY - rows[i]!.baselineY);
    if (d > 0.5) baselineGaps.push(d);
  }
  baselineGaps.sort((a, b) => a - b);
  const pitchGaps = baselineGaps.filter((d) => d >= 6.0);
  const medianPitch =
    pitchGaps.length > 0
      ? pitchGaps[Math.floor(pitchGaps.length / 2)]!
      : 12.0;

  const merged: TableRow[] = [];
  let i = 0;
  while (i < rows.length) {
    const curr = rows[i]!;
    const next = rows[i + 1];

    if (next) {
      const delta = Math.abs(curr.baselineY - next.baselineY);
      if (delta <= 5.0 && delta < medianPitch * 0.6) {
        let hasCollision = false;
        let currPopulated = 0;
        let nextPopulated = 0;

        for (let c = 0; c < columns.length; c++) {
          const cHasText =
            curr.cells[c] && curr.cells[c]!.text.trim().length > 0;
          const nHasText =
            next.cells[c] && next.cells[c]!.text.trim().length > 0;
          if (cHasText) currPopulated++;
          if (nHasText) nextPopulated++;
          if (cHasText && nHasText) {
            hasCollision = true;
            break;
          }
        }

        if (!hasCollision && currPopulated > 0 && nextPopulated > 0) {
          const mergedCells = curr.cells.map((cell, cIdx) => {
            const nextCell = next.cells[cIdx];
            if (cell.text.trim().length > 0) return cell;
            if (nextCell && nextCell.text.trim().length > 0) return nextCell;
            return cell;
          });

          const mergedRow: TableRow = {
            rowIndex: merged.length,
            bbox: [
              round3(Math.min(curr.bbox[0], next.bbox[0])),
              round3(Math.min(curr.bbox[1], next.bbox[1])),
              round3(Math.max(curr.bbox[2], next.bbox[2])),
              round3(Math.max(curr.bbox[3], next.bbox[3])),
            ],
            top: round3(Math.min(curr.top, next.top)),
            bottom: round3(Math.max(curr.bottom, next.bottom)),
            baselineY: round3((curr.baselineY + next.baselineY) / 2),
            cells: mergedCells,
            isHeaderCandidate: curr.isHeaderCandidate || next.isHeaderCandidate,
            headerConfidence: Math.max(
              curr.headerConfidence,
              next.headerConfidence,
            ),
          };

          merged.push(mergedRow);
          i += 2;
          continue;
        }
      }
    }

    merged.push({
      ...curr,
      rowIndex: merged.length,
    });
    i++;
  }

  return merged;
}

/**
 * 3.C Cell Assignment
 * Assigns items in each row to their respective column intervals.
 */
function isTrailingSuperscriptFootnote(
  curr: RawLineRow['items'][number],
  prev: RawLineRow['items'][number],
  joinedSoFar: string,
): boolean {
  const currText = curr.text.trim();
  const prevTrimmed = joinedSoFar.trim();
  if (!/^[1-9](?:,[1-9])*$/.test(currText)) return false;
  if (prevTrimmed.length < 4 || !/[A-Za-z0-9]$/.test(prevTrimmed)) return false;
  if (!(prev.fontSize > 0 && curr.fontSize > 0 && curr.fontSize <= prev.fontSize * 0.72)) {
    return false;
  }
  const prevHeight = prev.bbox[3] - prev.bbox[1];
  if (prevHeight <= 0) return false;
  return curr.bbox[1] >= prev.bbox[1] + prevHeight * 0.2;
}

export function assignCells(
  rows: RawLineRow[],
  columns: TableColumnBoundary[],
  pageHeight: number,
): {
  rows: TableRow[];
  unassigned: TableRegion['unassignedItems'];
  associatedBanners?: NonNullable<TableRegion['associatedBanners']>;
  warnings?: string[];
} {
  const tableRows: TableRow[] = [];
  const unassigned: TableRegion['unassignedItems'] = [];
  const associatedBanners: NonNullable<TableRegion['associatedBanners']> = [];
  const assignWarnings: string[] = [];

  for (let rIdx = 0; rIdx < rows.length; rIdx++) {
    const rawRow = rows[rIdx]!;
    const cells: TableCell[] = [];
    const assignedIndices = new Set<number>();

    // Determine exclusive column ownership per physical PdfTextItem (it.index).
    // Rules:
    // 1. Wide spanning items covering >= 2 columns with substantial overlap belong to the
    //    leftmost covered column (preserving colSpan for downstream header propagation).
    // 2. Ordinary items belong to the single column with maximum horizontal overlap width.
    // 3. Ties (<= 0.5 pt overlap difference) break by closest column center, then leftmost column,
    //    and emit an explicit ambiguity warning without duplicating or discarding the item.
    const itemsByCol = new Map<number, RawLineRow['items']>();
    for (const col of columns) itemsByCol.set(col.index, []);

    for (const it of rawRow.items) {
      const itemWidth = Math.max(0, it.bbox[2] - it.bbox[0]);
      const itemMidX = (it.bbox[0] + it.bbox[2]) / 2;

      const candidates = columns
        .map((col) => {
          const colWidth = Math.max(0, col.boundaryRight - col.boundaryLeft);
          const overlapWidth = Math.max(
            0,
            Math.min(it.bbox[2], col.boundaryRight) -
              Math.max(it.bbox[0], col.boundaryLeft),
          );
          const centerInside =
            itemMidX >= col.boundaryLeft && itemMidX <= col.boundaryRight;
          const wideStartInside =
            itemWidth > colWidth * 0.9 &&
            it.bbox[0] >= col.boundaryLeft &&
            it.bbox[0] <= col.boundaryRight;
          const matches = overlapWidth > 0 || centerInside || wideStartInside;
          const colMidX = (col.boundaryLeft + col.boundaryRight) / 2;
          return {
            col,
            colWidth,
            overlapWidth,
            centerDist: Math.abs(itemMidX - colMidX),
            matches,
          };
        })
        .filter((c) => c.matches);

      if (candidates.length === 0) {
        continue;
      }

      let ownerColIdx: number;
      if (candidates.length === 1) {
        ownerColIdx = candidates[0]!.col.index;
      } else {
        const substantialCols = candidates.filter(
          (c) =>
            c.overlapWidth > Math.min(6.0, c.colWidth * 0.25) ||
            (c.colWidth > 0 && c.overlapWidth >= c.colWidth * 0.6),
        );
        const isWideSpanning =
          substantialCols.length >= 2 &&
          itemWidth > substantialCols[0]!.colWidth * 1.15;

        if (isWideSpanning) {
          substantialCols.sort((a, b) => a.col.index - b.col.index);
          ownerColIdx = substantialCols[0]!.col.index;
        } else {
          candidates.sort((a, b) => {
            if (Math.abs(b.overlapWidth - a.overlapWidth) > 1e-6) {
              return b.overlapWidth - a.overlapWidth;
            }
            if (Math.abs(a.centerDist - b.centerDist) > 1e-6) {
              return a.centerDist - b.centerDist;
            }
            return a.col.index - b.col.index;
          });
          const best = candidates[0]!;
          const second = candidates[1]!;
          if (Math.abs(best.overlapWidth - second.overlapWidth) <= 0.5) {
            assignWarnings.push(
              `Ambiguous column ownership at row ${rIdx} for item "${it.text.trim()}" (cols ${best.col.index} vs ${second.col.index}, overlap ${round3(best.overlapWidth)} vs ${round3(second.overlapWidth)})`,
            );
          }
          ownerColIdx = best.col.index;
        }
      }

      itemsByCol.get(ownerColIdx)!.push(it);
      assignedIndices.add(it.index);
    }

    for (const col of columns) {
      const colItems = itemsByCol.get(col.index) ?? [];

      if (colItems.length > 0) {
        colItems.sort((a, b) => a.bbox[0] - b.bbox[0]);

        // Join multiple items with space if separated by a visible gap (> 1 pt),
        // excluding raised smaller-font superscript footnote markers (e.g. THQB1120HID + ³)
        let joinedText = '';
        let lastMainItem: RawLineRow['items'][number] | null = null;
        for (let i = 0; i < colItems.length; i++) {
          const curr = colItems[i]!;
          if (lastMainItem === null) {
            joinedText = curr.text;
            lastMainItem = curr;
          } else if (isTrailingSuperscriptFootnote(curr, lastMainItem, joinedText)) {
            continue;
          } else {
            const prev = colItems[i - 1]!;
            const gap = curr.bbox[0] - prev.bbox[2];
            joinedText += (gap > 1.0 ? ' ' : '') + curr.text;
            lastMainItem = curr;
          }
        }

        const minX = Math.min(...colItems.map((i) => i.bbox[0]));
        const minY = Math.min(...colItems.map((i) => i.bbox[1]));
        const maxX = Math.max(...colItems.map((i) => i.bbox[2]));
        const maxY = Math.max(...colItems.map((i) => i.bbox[3]));

        const maxFontSize = Math.max(...colItems.map((i) => i.fontSize));

        // Determine column span for wide spanning cells
        let colSpan = 1;
        if (columns.length > 1) {
          const coveredCols = columns.filter(
            (c) => maxX >= c.boundaryLeft && minX <= c.boundaryRight,
          );
          colSpan = Math.max(1, coveredCols.length);
        }

        cells.push({
          columnIndex: col.index,
          text: joinedText.trim(),
          bbox: [round3(minX), round3(minY), round3(maxX), round3(maxY)],
          top: round3(pageHeight - maxY),
          bottom: round3(pageHeight - minY),
          itemIndices: colItems.map((i) => i.index),
          fontSize: maxFontSize,
          colSpan,
        });
      } else {
        // Emit empty cell to maintain consistent grid structure
        const cellMinX = col.minX;
        const cellMaxX = col.maxX;
        cells.push({
          columnIndex: col.index,
          text: '',
          bbox: [
            round3(cellMinX),
            round3(rawRow.y1),
            round3(cellMaxX),
            round3(rawRow.y2),
          ],
          top: round3(rawRow.top),
          bottom: round3(rawRow.bottom),
          itemIndices: [],
          fontSize: 0,
          colSpan: 1,
        });
      }
    }

    const hasAssignedCell = cells.some((c) => c.text.length > 0);

    // Identify unassigned items in this row
    const rowUnassigned: RawLineRow['items'] = [];
    for (const it of rawRow.items) {
      if (!assignedIndices.has(it.index)) {
        rowUnassigned.push(it);
      }
    }

    if (!hasAssignedCell) {
      // Step 1: Do not emit phantom empty row!
      // Step 4: Check if row contains a banner/heading to the left of columns
      if (rowUnassigned.length > 0) {
        const allLeft = rowUnassigned.every(
          (it) => it.bbox[2] <= columns[0]!.minX + 30.0,
        );
        const rowText = rowUnassigned.map((it) => it.text.trim()).join(' ');
        if (allLeft && rowText.length > 0) {
          associatedBanners.push({
            text: rowText,
            bbox: [
              round3(Math.min(...rowUnassigned.map((it) => it.bbox[0]))),
              round3(Math.min(...rowUnassigned.map((it) => it.bbox[1]))),
              round3(Math.max(...rowUnassigned.map((it) => it.bbox[2]))),
              round3(Math.max(...rowUnassigned.map((it) => it.bbox[3]))),
            ],
            itemIndices: rowUnassigned.map((it) => it.index),
          });
          for (const it of rowUnassigned) {
            unassigned.push({
              itemIndex: it.index,
              text: it.text,
              bbox: it.bbox,
              reason: 'Associated table banner: positioned left of table columns',
            });
          }
        } else {
          for (const it of rowUnassigned) {
            unassigned.push({
              itemIndex: it.index,
              text: it.text,
              bbox: it.bbox,
              reason: `Item at X=${it.x} fell outside all ${columns.length} column boundaries`,
            });
          }
        }
      }
      continue;
    }

    for (const it of rowUnassigned) {
      unassigned.push({
        itemIndex: it.index,
        text: it.text,
        bbox: it.bbox,
        reason: `Item at X=${it.x} fell outside all ${columns.length} column boundaries`,
      });
    }

    tableRows.push({
      rowIndex: tableRows.length,
      bbox: [
        round3(rawRow.x1),
        round3(rawRow.y1),
        round3(rawRow.x2),
        round3(rawRow.y2),
      ],
      top: round3(rawRow.top),
      bottom: round3(rawRow.bottom),
      baselineY: round3(rawRow.baselineY),
      cells,
      isHeaderCandidate: false,
      headerConfidence: 0,
    });
  }

  // Step 2: Merge complementary jitter rows
  const mergedRows = mergeComplementaryJitterRows(tableRows, columns);

  return {
    rows: mergedRows,
    unassigned,
    associatedBanners:
      associatedBanners.length > 0 ? associatedBanners : undefined,
    warnings: assignWarnings.length > 0 ? assignWarnings : undefined,
  };
}

/**
 * 3.E Header Candidates
 * Scores and identifies candidate header rows based on structural and typography clues.
 */
export function identifyHeaderCandidates(
  rows: TableRow[],
  columns: TableColumnBoundary[],
): { headerRowIndices: number[]; warnings: string[] } {
  const headerRowIndices: number[] = [];
  const warnings: string[] = [];

  if (rows.length === 0) return { headerRowIndices, warnings };

  // Determine median font size of data rows (rows 1..)
  const fontSizes = rows
    .slice(1)
    .flatMap((r) => r.cells.map((c) => c.fontSize))
    .filter((s) => s > 0);
  fontSizes.sort((a, b) => a - b);
  const medianFontSize =
    fontSizes.length > 0 ? fontSizes[Math.floor(fontSizes.length / 2)]! : 10;

  const HEADER_KEYWORD_PATTERN =
    /\b(rating|order(?:\s+code|\s+no)?|part(?:\s+number|\s+no)?|catalogue(?:\s+number|\s+no)?|catalog|sku|poles?|1p|2p|3p|4p|type|description|current|voltage|performance|characteristics|in|ui|ue|icu|amps?|ka)\b/i;
  const DATA_ROW_NUMERIC_CELL_PATTERN = /^\d+(?:[.,]\d+)?$/;
  const DATA_ROW_SKU_CELL_PATTERN =
    /^(?:\d{3}\s+\d{2,3}|\d\s+\d{3}\s+\d{2}|(?=[A-Z0-9-]*\d)(?=[A-Z0-9-]*[A-Z])[A-Z0-9-]{5,})$/i;

  // Inspect leading header stack (bounded to at most 5 rows) and stop immediately
  // when a commercial data row (SKU-like or numeric data structure) is encountered.
  const maxInspect = Math.min(5, rows.length);
  for (let i = 0; i < maxInspect; i++) {
    const row = rows[i]!;
    const nonEmptyCells = row.cells.map((c) => c.text.trim()).filter(Boolean);
    const populatedCells = nonEmptyCells.length;
    const rowText = row.cells.map((c) => c.text).join(' ');

    const hasSkuLikeCell = nonEmptyCells.some((t) => DATA_ROW_SKU_CELL_PATTERN.test(t));
    const numericCellCount = nonEmptyCells.filter((t) => DATA_ROW_NUMERIC_CELL_PATTERN.test(t)).length;
    const startsWithNumeric =
      nonEmptyCells.length > 0 && DATA_ROW_NUMERIC_CELL_PATTERN.test(nonEmptyCells[0]!);
    const isCommercialDataRow =
      populatedCells >= 2 &&
      (hasSkuLikeCell ||
        numericCellCount >= 2 ||
        (startsWithNumeric && !HEADER_KEYWORD_PATTERN.test(rowText)));
    if (isCommercialDataRow) {
      break;
    }

    let score = 0;

    // Clue 1: Topmost position (bonus, but insufficient by itself without typographical or textual clues)
    if (i === 0) score += 0.25;
    else if (i === 1 && headerRowIndices.includes(0)) score += 0.15;
    else if (i === 2 && headerRowIndices.length > 0) score += 0.1;

    // Clue 2: Distinct font size or prominence
    const rowFontSizes = row.cells.map((c) => c.fontSize).filter((s) => s > 0);
    const rowMaxFont = rowFontSizes.length > 0 ? Math.max(...rowFontSizes) : 0;
    if (rowMaxFont > medianFontSize) score += 0.3;

    // Clue 3: Non-numeric header keywords (must match standalone words, not substrings in SKUs)
    if (HEADER_KEYWORD_PATTERN.test(rowText)) {
      score += 0.35;
    }

    // Clue 4: High column occupancy
    if (populatedCells >= Math.min(2, columns.length)) score += 0.15;

    row.headerConfidence = round3(Math.min(1.0, score));
    if (row.headerConfidence >= 0.5) {
      row.isHeaderCandidate = true;
      headerRowIndices.push(i);
    }
  }

  if (headerRowIndices.length === 0) {
    warnings.push(
      'No explicit table header row was recognized with high confidence.',
    );
  }

  return { headerRowIndices, warnings };
}

/**
 * Represents an independent horizontal partition of a candidate table block.
 */
export interface HorizontalPartition {
  rows: RawLineRow[];
  spanningBanners?: {
    text: string;
    bbox: [number, number, number, number];
    itemIndices: number[];
  }[];
}

/**
 * Common table column header concepts that typically repeat when two parallel tables are side-by-side.
 */
const REPEATING_HEADER_CONCEPTS = [
  'cat',
  'catalog',
  'catalogue',
  'part',
  'code',
  'number',
  'pack',
  'volts',
  'voltage',
  'amps',
  'ampere',
  'current',
  'description',
  'type',
  'pigtail',
  'lead',
  'rating',
  'order',
  'terminals',
  'wire',
  'mounting',
  'shaft',
  'poles',
];

/**
 * Keywords indicating independent sub-table titles or functional section headers.
 */
const TITLE_SECTION_KEYWORDS =
  /\b(shunt|undervoltage|release|direct|variable|rotary|flex|external|dimensions|weights|auxiliaries|invertor|handles|mounting|accessories|mechanism|component)\b/i;

/**
 * Evaluates whether a candidate vertical gutter represents a true boundary between two independent parallel tables.
 */
function isGenuineTableSplit(
  leftBlockRows: RawLineRow[],
  rightBlockRows: RawLineRow[],
  gutterWidth: number,
  minColumns = 2,
  minRows = 2,
): boolean {
  const leftItems = leftBlockRows.flatMap((r) => r.items);
  const rightItems = rightBlockRows.flatMap((r) => r.items);

  const leftCols = detectColumns(leftItems, 6.0);
  const rightCols = detectColumns(rightItems, 6.0);

  // Criterion 1: Both sides must independently have at least minColumns
  if (leftCols.length < minColumns || rightCols.length < minColumns) {
    return false;
  }

  // Criterion 2: Multi-column row occupancy on both sides
  let leftMultiColRows = 0;
  for (const r of leftBlockRows) {
    const colsOccupied = new Set<number>();
    for (const it of r.items) {
      const mid = (it.bbox[0] + it.bbox[2]) / 2;
      for (const c of leftCols) {
        if (mid >= c.boundaryLeft && mid <= c.boundaryRight) colsOccupied.add(c.index);
      }
    }
    if (colsOccupied.size >= 2) leftMultiColRows++;
  }

  let rightMultiColRows = 0;
  for (const r of rightBlockRows) {
    const colsOccupied = new Set<number>();
    for (const it of r.items) {
      const mid = (it.bbox[0] + it.bbox[2]) / 2;
      for (const c of rightCols) {
        if (mid >= c.boundaryLeft && mid <= c.boundaryRight) colsOccupied.add(c.index);
      }
    }
    if (colsOccupied.size >= 2) rightMultiColRows++;
  }

  if (
    leftMultiColRows < Math.min(minRows, 2) ||
    rightMultiColRows < Math.min(minRows, 2)
  ) {
    return false;
  }

  // Criterion 3: Gutter prominence relative to internal column gaps
  const leftGaps: number[] = [];
  for (let i = 0; i < leftCols.length - 1; i++) {
    const g = leftCols[i + 1]!.minX - leftCols[i]!.maxX;
    if (g > 0) leftGaps.push(g);
  }
  const rightGaps: number[] = [];
  for (let i = 0; i < rightCols.length - 1; i++) {
    const g = rightCols[i + 1]!.minX - rightCols[i]!.maxX;
    if (g > 0) rightGaps.push(g);
  }

  leftGaps.sort((a, b) => a - b);
  rightGaps.sort((a, b) => a - b);
  const medLeft =
    leftGaps.length > 0 ? leftGaps[Math.floor(leftGaps.length / 2)]! : 12;
  const medRight =
    rightGaps.length > 0 ? rightGaps[Math.floor(rightGaps.length / 2)]! : 12;
  const maxInternalGap = Math.max(medLeft, medRight);

  const isWiderThanInternals =
    gutterWidth >= 1.35 * medLeft && gutterWidth >= 1.35 * medRight;
  const isBroadGutter =
    gutterWidth >= 28.0 && gutterWidth >= 1.15 * maxInternalGap;

  // Criterion 4: Structural Autonomy (Separate headers or independent sub-table titles)
  // Scan top 5 rows (or up to repeated dual-panel header row when present) so deep product rows
  // like Eaton p.295 (rows 5..9) do not trigger false repeating-header splits.
  const scanLimit =
    leftBlockRows.some((r, idx) => idx <= 5 && /\bpack\b/i.test(r.items.map((i) => i.text).join(' ')))
      ? 6
      : 5;
  const leftHeaderWords = new Set<string>();
  const rightHeaderWords = new Set<string>();

  for (const r of leftBlockRows.slice(0, scanLimit)) {
    for (const it of r.items) {
      it.text
        .toLowerCase()
        .split(/[\s,/.\-]+/)
        .forEach((w) => {
          if (w.length >= 2) leftHeaderWords.add(w);
        });
    }
  }
  for (const r of rightBlockRows.slice(0, scanLimit)) {
    for (const it of r.items) {
      it.text
        .toLowerCase()
        .split(/[\s,/.\-]+/)
        .forEach((w) => {
          if (w.length >= 2) rightHeaderWords.add(w);
        });
    }
  }

  const repeatingConcepts = REPEATING_HEADER_CONCEPTS.filter(
    (c) => leftHeaderWords.has(c) && rightHeaderWords.has(c),
  );

  const leftTitles = leftBlockRows
    .slice(0, 2)
    .map((r) => r.items.map((it) => it.text).join(' '))
    .join(' ');
  const rightTitles = rightBlockRows
    .slice(0, 2)
    .map((r) => r.items.map((it) => it.text).join(' '))
    .join(' ');

  const hasIndependentTitles =
    TITLE_SECTION_KEYWORDS.test(leftTitles) &&
    TITLE_SECTION_KEYWORDS.test(rightTitles) &&
    leftTitles.trim() !== rightTitles.trim();

  // Also support asymmetric parallel schemas (e.g. accessory/product table beside dimensions/electrical ratings table)
  const PRODUCT_CONCEPTS = [
    'cat',
    'nos',
    'catalog',
    'catalogue',
    'part',
    'code',
    'number',
    'no',
    'pack',
    'order',
    'type',
    'item',
  ];
  const DIMENSION_CONCEPTS = [
    'width',
    'height',
    'depth',
    'dimension',
    'dimensions',
    'weight',
    'weights',
    'poles',
    'size',
    'electrical',
    'characteristics',
  ];

  const leftHasProduct = PRODUCT_CONCEPTS.some((c) => leftHeaderWords.has(c));
  const leftHasDim = DIMENSION_CONCEPTS.some((c) => leftHeaderWords.has(c));
  const rightHasProduct = PRODUCT_CONCEPTS.some((c) => rightHeaderWords.has(c));
  const rightHasDim = DIMENSION_CONCEPTS.some((c) => rightHeaderWords.has(c));

  const hasAsymmetricParallelSchemas =
    (leftHasProduct && rightHasDim) || (leftHasDim && rightHasProduct);

  const hasRepeatedCatalogSchema =
    repeatingConcepts.includes('pack') &&
    (repeatingConcepts.includes('cat') || repeatingConcepts.includes('nos'));

  const hasNarrowRepeatedDualPanel =
    hasRepeatedCatalogSchema && gutterWidth >= 14.0 && gutterWidth < 18.0 && gutterWidth >= medLeft && gutterWidth >= medRight;
  if (!isWiderThanInternals && !isBroadGutter && !hasNarrowRepeatedDualPanel) {
    return false;
  }

  return (
    repeatingConcepts.length > 0 ||
    hasIndependentTitles ||
    hasAsymmetricParallelSchemas
  );
}

/**
 * Segments a candidate vertical row block horizontally into independent parallel table partitions
 * when persistent vertical whitespace gutters and independent column/header structures exist.
 */
export function segmentBlockHorizontally(
  blockRows: RawLineRow[],
  minColumns = 2,
  minRows = 2,
  minHorizontalGutter = 18.0,
  inheritedSpanningBanners?: {
    text: string;
    bbox: [number, number, number, number];
    itemIndices: number[];
  }[],
): HorizontalPartition[] {
  if (blockRows.length < minRows) {
    return [{ rows: blockRows, spanningBanners: inheritedSpanningBanners }];
  }

  const blockMinX = Math.min(...blockRows.map((r) => r.x1));
  const blockMaxX = Math.max(...blockRows.map((r) => r.x2));
  const blockWidth = blockMaxX - blockMinX;
  if (blockWidth < 140) {
    return [{ rows: blockRows, spanningBanners: inheritedSpanningBanners }];
  }

  // Identify top spanning banners (items that span across > 55% of the block width)
  // or intro prose rows preceding a repeated dual-panel header row (e.g. Pack | Cat.Nos ... Pack | Cat.Nos).
  const repeatedHeaderIdx = blockRows.findIndex((r, idx) => {
    if (idx > 8) return false;
    const txt = r.items.map((it) => it.text.trim()).join(' ');
    const packMatches = txt.match(/\bpack\b/gi)?.length ?? 0;
    const catMatches = txt.match(/\b(?:cat\.?\s*nos?\.?|catalog(?:ue)?\s*no\.?|order(?:ing)?\s*code)\b/gi)?.length ?? 0;
    return (packMatches >= 2 && catMatches >= 1) || catMatches >= 2;
  });

  const spanningBanners = [...(inheritedSpanningBanners ?? [])];
  const bodyRows: RawLineRow[] = [];

  for (let i = 0; i < blockRows.length; i++) {
    const row = blockRows[i]!;
    const isTopRow = i <= 1 || (repeatedHeaderIdx > 0 && i < repeatedHeaderIdx);
    const rowWidth = row.x2 - row.x1;
    const hasSpanningItem = row.items.some(
      (it) => it.bbox[2] - it.bbox[0] > blockWidth * 0.55,
    );
    // A multi-item row is only a top spanning banner if it does NOT contain a wide vertical whitespace gutter
    let hasGutterInRow = false;
    const sortedRowItems = [...row.items].sort((a, b) => a.bbox[0] - b.bbox[0]);
    for (let k = 1; k < sortedRowItems.length; k++) {
      if (
        sortedRowItems[k]!.bbox[0] - sortedRowItems[k - 1]!.bbox[2] >=
        minHorizontalGutter
      ) {
        hasGutterInRow = true;
        break;
      }
    }
    const isSpanningRow =
      isTopRow &&
      (hasSpanningItem ||
        (!hasGutterInRow && repeatedHeaderIdx > 0 && i < repeatedHeaderIdx) ||
        (!hasGutterInRow &&
          row.items.length <= 2 &&
          rowWidth > blockWidth * 0.7));

    if (isSpanningRow) {
      const rowText = row.items.map((it) => it.text.trim()).join(' ');
      spanningBanners.push({
        text: rowText,
        bbox: [
          round3(row.x1),
          round3(row.y1),
          round3(row.x2),
          round3(row.y2),
        ],
        itemIndices: row.items.map((it) => it.index),
      });
    } else {
      bodyRows.push(row);
    }
  }

  if (bodyRows.length < minRows) {
    return [{ rows: blockRows, spanningBanners: inheritedSpanningBanners }];
  }

  const nonSpanningItems = bodyRows
    .flatMap((r) => r.items)
    .filter((it) => it.bbox[2] - it.bbox[0] <= blockWidth * 0.55);
  if (nonSpanningItems.length < 4) {
    return [{ rows: blockRows, spanningBanners: inheritedSpanningBanners }];
  }

  const sortedByX = [...nonSpanningItems].sort(
    (a, b) => a.bbox[0] - b.bbox[0],
  );
  const intervals: { left: number; right: number; gap: number }[] = [];
  let currentMaxX = sortedByX[0]!.bbox[2];

  for (let i = 1; i < sortedByX.length; i++) {
    const item = sortedByX[i]!;
    if (item.bbox[0] > currentMaxX) {
      const gap = item.bbox[0] - currentMaxX;
      intervals.push({
        left: currentMaxX,
        right: item.bbox[0],
        gap,
      });
      currentMaxX = item.bbox[2];
    } else {
      currentMaxX = Math.max(currentMaxX, item.bbox[2]);
    }
  }

  // Filter significant candidate gutters: gap >= effectiveMinGutter and breadth >= 15% on both sides.
  // Restrict <18pt gutters (14.0 pt) strictly to blocks with repeated dual-panel headers
  // or explicit asymmetric "Electrical characteristics" parallel panels.
  const hasElectricalCharacteristics = blockRows.slice(0, 4).some((r) =>
    /\belectrical\s+characteristics\b/i.test(r.items.map((it) => it.text).join(' ')),
  );
  const effectiveMinGutter =
    repeatedHeaderIdx >= 0 || hasElectricalCharacteristics
      ? Math.min(minHorizontalGutter, 14.0)
      : minHorizontalGutter;
  const candidateGutters = intervals.filter((g) => {
    const leftWidth = g.left - blockMinX;
    const rightWidth = blockMaxX - g.right;
    return (
      g.gap >= effectiveMinGutter &&
      leftWidth >= blockWidth * 0.15 &&
      rightWidth >= blockWidth * 0.15
    );
  });

  if (candidateGutters.length === 0) {
    return [{ rows: blockRows, spanningBanners: inheritedSpanningBanners }];
  }

  for (const gutter of candidateGutters) {
    // Reject split if any body row has an item crossing the proposed gutter
    const hasCrossingItem = bodyRows.some((row) =>
      row.items.some((it) => it.bbox[0] < gutter.left - 1.0 && it.bbox[2] > gutter.right + 1.0),
    );
    if (hasCrossingItem) continue;

    // Partition body rows into left and right
    const leftBlockRows: RawLineRow[] = [];
    const rightBlockRows: RawLineRow[] = [];

    for (const row of bodyRows) {
      const leftRowItems = row.items.filter(
        (it) => it.bbox[2] <= gutter.left + 2.0,
      );
      const rightRowItems = row.items.filter(
        (it) => it.bbox[0] >= gutter.right - 2.0,
      );

      if (leftRowItems.length > 0) {
        leftBlockRows.push({
          ...row,
          x1: Math.min(...leftRowItems.map((it) => it.bbox[0])),
          y1: Math.min(...leftRowItems.map((it) => it.bbox[1])),
          x2: Math.max(...leftRowItems.map((it) => it.bbox[2])),
          y2: Math.max(...leftRowItems.map((it) => it.bbox[3])),
          items: leftRowItems,
        });
      }
      if (rightRowItems.length > 0) {
        rightBlockRows.push({
          ...row,
          x1: Math.min(...rightRowItems.map((it) => it.bbox[0])),
          y1: Math.min(...rightRowItems.map((it) => it.bbox[1])),
          x2: Math.max(...rightRowItems.map((it) => it.bbox[2])),
          y2: Math.max(...rightRowItems.map((it) => it.bbox[3])),
          items: rightRowItems,
        });
      }
    }

    if (
      isGenuineTableSplit(
        leftBlockRows,
        rightBlockRows,
        gutter.gap,
        minColumns,
        minRows,
      )
    ) {
      const leftPartitions = segmentBlockHorizontally(
        leftBlockRows,
        minColumns,
        minRows,
        minHorizontalGutter,
        spanningBanners.length > 0 ? spanningBanners : undefined,
      );
      const rightPartitions = segmentBlockHorizontally(
        rightBlockRows,
        minColumns,
        minRows,
        minHorizontalGutter,
        spanningBanners.length > 0 ? spanningBanners : undefined,
      );
      return [...leftPartitions, ...rightPartitions];
    }
  }

  return [{ rows: blockRows, spanningBanners: inheritedSpanningBanners }];
}

/**
 * 3.D Table Region Detection & Full Page Reconstruction
 * Converts positioned PDF page items into structured candidate table regions.
 */
export function reconstructPageTables(
  pageGeometry: PdfPageGeometry,
  options: ReconstructTablesOptions = {},
): TableRegion[] {
  const verticalTolerance = options.verticalTolerance ?? 3.5;
  const minRows = options.minRows ?? 2;
  const minColumns = options.minColumns ?? 2;
  const minColumnGap = options.minColumnGap ?? 6.0;

  // Filter out whitespace-only items and split any coalesced paired catalog-SKU items
  const nonBlankItems = splitPairedSkuTextItems(
    pageGeometry.items.filter((it) => it.text.trim().length > 0),
  );
  if (nonBlankItems.length === 0) return [];

  // Step 1: Cluster items into physical line rows
  const allRows = clusterRows(nonBlankItems, verticalTolerance);
  if (allRows.length < minRows) return [];

  // Step 2: Partition rows into candidate table blocks
  // A table block is broken by:
  // a) A large vertical gap (> 36 pt, or relative jump > 16 pt and > 2.2x median gap)
  // b) An explicit multi-column header row or title banner appearing after data rows
  const candidateRowBlocks: RawLineRow[][] = [];
  let currentBlock: RawLineRow[] = [];
  let dataRowCount = 0;

  const HEADER_BREAK_PATTERN =
    /\b(rating|order(?:\s+code|\s+no)?|part(?:\s+number|\s+no)?|catalogue(?:\s+number|\s+no)?|catalog|ordering\s+code)\b/i;
  const NUMBERED_SECTION_HEADING_PATTERN = /^\d+(?:\.\d+)?\.\s*[A-Z]{2,}/;
  const TABULAR_HEADER_HINT_PATTERN =
    /\b(?:order(?:\s+code|\s+no)|part(?:\s+number|\s+no)|catalogue(?:\s+number|\s+no)|ordering\s+code|In\s*\(A\)|3P|4P|kA)\b/i;

  for (let i = 0; i < allRows.length; i++) {
    const row = allRows[i]!;
    const prevRow = currentBlock[currentBlock.length - 1];

    if (prevRow) {
      const verticalGap = row.top - prevRow.bottom;

      const prevGaps: number[] = [];
      const multiItemRows = currentBlock.filter((r) => r.items.length >= 2);
      for (let j = 1; j < multiItemRows.length; j++) {
        prevGaps.push(multiItemRows[j]!.top - multiItemRows[j - 1]!.bottom);
      }
      prevGaps.sort((a, b) => a - b);
      const medianGap =
        prevGaps.length > 0 ? prevGaps[Math.floor(prevGaps.length / 2)]! : 0;

      const isRelativeJump =
        currentBlock.length >= 3 &&
        medianGap > 0 &&
        medianGap <= 12.0 &&
        verticalGap > 16.0 &&
        verticalGap > medianGap * 2.2;

      const isLargeGap = verticalGap > 36.0 || isRelativeJump;

      const isHeaderBreak =
        dataRowCount >= 2 &&
        (row.items.some((it) => HEADER_BREAK_PATTERN.test(it.text.trim())) ||
          (row.items.length === 1 && row.x2 - row.x1 > 220));

      let isProseToSectionBreak = false;
      if (currentBlock.length >= 2) {
        const rowText = row.items
          .map((it) => it.text.trim())
          .filter(Boolean)
          .join(' ')
          .replace(/\s+/g, ' ')
          .trim();
        const rowCollapsedText = row.items
          .map((it) => it.text.trim())
          .filter(Boolean)
          .join('')
          .replace(/\s+/g, ' ')
          .trim();
        const isNumberedHeading =
          NUMBERED_SECTION_HEADING_PATTERN.test(rowText) ||
          NUMBERED_SECTION_HEADING_PATTERN.test(rowCollapsedText);

        if (isNumberedHeading) {
          const allProseRows = currentBlock.every((r) => {
            const text = r.items
              .map((it) => it.text.trim())
              .filter(Boolean)
              .join(' ')
              .replace(/\s+/g, ' ')
              .trim();
            const wordCount = text.length > 0 ? text.split(/\s+/).length : 0;
            return (
              r.x2 - r.x1 > 120 &&
              wordCount >= 5 &&
              !TABULAR_HEADER_HINT_PATTERN.test(text)
            );
          });

          if (allProseRows) {
            const proseGaps: number[] = [];
            for (let j = 1; j < currentBlock.length; j++) {
              proseGaps.push(currentBlock[j]!.top - currentBlock[j - 1]!.bottom);
            }
            proseGaps.sort((a, b) => a - b);
            const proseMedianGap =
              proseGaps.length > 0 ? proseGaps[Math.floor(proseGaps.length / 2)]! : 0;
            if (
              proseMedianGap > 0 &&
              verticalGap > 16.0 &&
              verticalGap > proseMedianGap * 2.0
            ) {
              isProseToSectionBreak = true;
            }
          }
        }
      }

      if (isLargeGap || isHeaderBreak || isProseToSectionBreak) {
        if (currentBlock.length >= minRows) {
          candidateRowBlocks.push(currentBlock);
        }
        currentBlock = [];
        dataRowCount = 0;
      }
    }

    currentBlock.push(row);

    if (row.items.length >= 2) {
      const rowText = row.items.map((it) => it.text).join(' ');
      const isHeaderLike =
        /\b(rating|rated|order|code|part|catalogue|catalog|description|frame|protection|terminals?|poles?|magnetic|thermal|fixed|electronic|front|amps?|current|voltage)\b/i.test(
          rowText,
        );
      if (!isHeaderLike && /\b\d{1,4}\b/.test(rowText)) {
        dataRowCount++;
      }
    }
  }

  if (currentBlock.length >= minRows) {
    candidateRowBlocks.push(currentBlock);
  }

  // Step 3: Horizontal Table Region Segmentation
  // Partition each vertical candidate block into one or more independent horizontal table structures
  const minHorizontalGutter = options.minHorizontalGutter ?? 18.0;
  const tablePartitions: HorizontalPartition[] = [];
  for (const blockRows of candidateRowBlocks) {
    const partitions = segmentBlockHorizontally(
      blockRows,
      minColumns,
      minRows,
      minHorizontalGutter,
    );
    tablePartitions.push(...partitions);
  }

  // Step 4: Reconstruct each table partition
  const tableRegions: TableRegion[] = [];
  let tableIndex = 0;

  for (const partition of tablePartitions) {
    const blockRows = partition.rows;
    const blockItems = blockRows.flatMap((r) => r.items);
    const columns = detectColumns(blockItems, minColumnGap);

    const warnings: string[] = [];

    // Table must have at least minColumns
    if (columns.length < minColumns) {
      // Not a multi-column table (e.g. narrative paragraph or single-column list)
      continue;
    }

    // Verify block has multiple rows with text in at least 2 distinct columns
    let multiColRowCount = 0;
    for (const r of blockRows) {
      const colsInRow = new Set<number>();
      for (const it of r.items) {
        const midX = (it.bbox[0] + it.bbox[2]) / 2;
        for (const col of columns) {
          if (midX >= col.boundaryLeft && midX <= col.boundaryRight) {
            colsInRow.add(col.index);
          }
        }
      }
      if (colsInRow.size >= 2) multiColRowCount++;
    }

    // If fewer than minRows rows have data in multiple columns, it's not a table
    if (multiColRowCount < Math.min(minRows, 2)) {
      continue;
    }

    // Step 5: Assign cells
    const {
      rows: tableRows,
      unassigned,
      associatedBanners,
      warnings: assignWarnings,
    } = assignCells(blockRows, columns, pageGeometry.height);
    if (assignWarnings && assignWarnings.length > 0) {
      warnings.push(...assignWarnings);
    }

    // Step 6: Detect header candidates
    const { headerRowIndices, warnings: headerWarnings } =
      identifyHeaderCandidates(tableRows, columns);
    warnings.push(...headerWarnings);

    // Compute table bounding box: bounded by table columns and populated cells
    const populatedCellsList = tableRows.flatMap((r) =>
      r.cells.filter((c) => c.text.length > 0),
    );
    const minX =
      populatedCellsList.length > 0
        ? Math.min(...populatedCellsList.map((c) => c.bbox[0]))
        : Math.min(...blockRows.map((r) => r.x1));
    const minY =
      populatedCellsList.length > 0
        ? Math.min(...populatedCellsList.map((c) => c.bbox[1]))
        : Math.min(...blockRows.map((r) => r.y1));
    const maxX =
      populatedCellsList.length > 0
        ? Math.max(...populatedCellsList.map((c) => c.bbox[2]))
        : Math.max(...blockRows.map((r) => r.x2));
    const maxY =
      populatedCellsList.length > 0
        ? Math.max(...populatedCellsList.map((c) => c.bbox[3]))
        : Math.max(...blockRows.map((r) => r.y2));
    const top =
      populatedCellsList.length > 0
        ? Math.min(...populatedCellsList.map((c) => c.top))
        : Math.min(...blockRows.map((r) => r.top));
    const bottom =
      populatedCellsList.length > 0
        ? Math.max(...populatedCellsList.map((c) => c.bottom))
        : Math.max(...blockRows.map((r) => r.bottom));

    // Quality / confidence scoring
    const totalCells = tableRows.length * columns.length;
    const populatedCells = tableRows.reduce(
      (sum, r) => sum + r.cells.filter((c) => c.text.length > 0).length,
      0,
    );
    const fillRatio = totalCells > 0 ? populatedCells / totalCells : 0;
    const hasHeaderBonus = headerRowIndices.length > 0 ? 0.2 : 0;
    const unassignedPenalty =
      unassigned.length > 0 ? Math.min(0.2, unassigned.length * 0.05) : 0;

    const confidence = round3(
      Math.max(
        0.1,
        Math.min(1.0, 0.4 + fillRatio * 0.4 + hasHeaderBonus - unassignedPenalty),
      ),
    );

    const mergedBanners = [
      ...(partition.spanningBanners ?? []),
      ...(associatedBanners ?? []),
    ];
    const bannerItemIndices = partition.spanningBanners
      ? partition.spanningBanners.flatMap((b) => b.itemIndices)
      : [];
    const allSourceItemIndices = Array.from(
      new Set([...blockItems.map((i) => i.index), ...bannerItemIndices]),
    );

    tableRegions.push({
      page: pageGeometry.page,
      tableIndex,
      bbox: [round3(minX), round3(minY), round3(maxX), round3(maxY)],
      top: round3(top),
      bottom: round3(bottom),
      columns,
      rows: tableRows,
      headerRowIndices,
      sourceItemIndices: allSourceItemIndices,
      unassignedItems: unassigned,
      associatedBanners: mergedBanners.length > 0 ? mergedBanners : undefined,
      confidence,
      warnings,
    });

    tableIndex++;
  }

  return tableRegions;
}
