import type { AttributeGroup, SourceLocator } from '@catalogos/shared';

export interface ExtractedField {
  key: string;
  label: string;
  group: AttributeGroup;
  unit: string | null;
  dataType: 'string' | 'number' | 'boolean' | 'enum';
  /** Canonical, normalised value. */
  value: string;
  /** Exactly what the source document contained, preserved for traceability. */
  rawValue: string;
  confidence: number;
  locator: SourceLocator;
  warning?: string;
}

export interface ExtractedProduct {
  sku: string;
  name: string;
  description: string | null;
  brand: string | null;
  category: string | null;
  /** Product-level attributes (everything except the five core identity fields). */
  attributes: ExtractedField[];
  /** Every populated source cell, including the core identity fields. */
  sources: ExtractedField[];
  confidence: number;
  locator: SourceLocator;
  warnings: string[];
}

export interface ExtractionResult {
  products: ExtractedProduct[];
  warnings: string[];
  sheets: string[];
  rowsSeen: number;
  provider: string;
}

export interface SheetData {
  name: string;
  rows: string[][];
  sourceType: 'spreadsheet' | 'pdf' | 'text';
}

export const CORE_KEYS = new Set(['sku', 'name', 'description', 'brand', 'category']);
