import { describe, expect, it } from 'vitest';
import {
  bulkProductSchema,
  createExportSchema,
  createTemplateSchema,
  saveClassificationSchema,
  updateProductSchema,
} from '@catalogos/shared';

/**
 * Regression coverage for GHSA-mrhx-c7xc-m3w5.
 *
 * Zod validates an array's length before parsing its elements, so these bounds make an
 * oversized payload fail with one `too_big` issue instead of allocating an issue for
 * every failing element.
 */
const MAX_COLLECTION_ITEMS = 1000;

function productAttributes(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    key: `attribute_${index}`,
    value: `value_${index}`,
  }));
}

function classificationAttributes(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    etimFeature: `EF${index}`,
    etimLabel: `Feature ${index}`,
    value: `value_${index}`,
    sourceAttributeKey: `attribute_${index}`,
    confidence: 0.9,
    missing: false,
  }));
}

function mapping(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    column: `Column ${index}`,
    source: 'field',
    attributeKey: 'sku',
  }));
}

function uuid(index: number) {
  return `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
}

describe('collection bounds', () => {
  it('accepts the maximum product attribute count and rejects one more', () => {
    expect(updateProductSchema.safeParse({ attributes: productAttributes(MAX_COLLECTION_ITEMS) }).success).toBe(
      true,
    );

    const result = updateProductSchema.safeParse({
      attributes: productAttributes(MAX_COLLECTION_ITEMS + 1),
    });
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.issues).toHaveLength(1);
    expect(result.error.issues[0]!.code).toBe('too_big');
  });

  it('rejects an oversized product attribute array before validating every element', () => {
    // Every element is invalid on its own. A length check must run first so the parser
    // does not accumulate one or more issues per element.
    const result = updateProductSchema.safeParse({
      attributes: Array.from({ length: 50_001 }, () => ({ key: '', value: 1 })),
    });
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.issues).toHaveLength(1);
    expect(result.error.issues[0]!.code).toBe('too_big');
  });

  it('bounds classification attributes', () => {
    expect(
      saveClassificationSchema.safeParse({ attributes: classificationAttributes(MAX_COLLECTION_ITEMS) }).success,
    ).toBe(true);

    const result = saveClassificationSchema.safeParse({
      attributes: classificationAttributes(MAX_COLLECTION_ITEMS + 1),
    });
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.issues).toHaveLength(1);
    expect(result.error.issues[0]!.code).toBe('too_big');
  });

  it('bounds export and template mapping arrays', () => {
    const projectId = uuid(0);

    expect(
      createExportSchema.safeParse({ projectId, format: 'csv', mapping: mapping(MAX_COLLECTION_ITEMS) }).success,
    ).toBe(true);
    expect(
      createTemplateSchema.safeParse({ name: 'Template', format: 'csv', mapping: mapping(MAX_COLLECTION_ITEMS) })
        .success,
    ).toBe(true);

    const oversizedExport = createExportSchema.safeParse({
      projectId,
      format: 'csv',
      mapping: mapping(MAX_COLLECTION_ITEMS + 1),
    });
    expect(oversizedExport.success).toBe(false);
    if (!oversizedExport.success) {
      expect(oversizedExport.error.issues).toHaveLength(1);
      expect(oversizedExport.error.issues[0]!.code).toBe('too_big');
    }

    const oversizedTemplate = createTemplateSchema.safeParse({
      name: 'Template',
      format: 'csv',
      mapping: mapping(MAX_COLLECTION_ITEMS + 1),
    });
    expect(oversizedTemplate.success).toBe(false);
    if (!oversizedTemplate.success) {
      expect(oversizedTemplate.error.issues).toHaveLength(1);
      expect(oversizedTemplate.error.issues[0]!.code).toBe('too_big');
    }
  });

  it('keeps the existing product ID collection bounds', () => {
    const bulkIds = Array.from({ length: MAX_COLLECTION_ITEMS + 1 }, (_, index) => uuid(index));
    expect(bulkProductSchema.safeParse({ productIds: bulkIds, action: 'approve' }).success).toBe(false);

    const exportIds = Array.from({ length: 5001 }, (_, index) => uuid(index));
    expect(
      createExportSchema.safeParse({ projectId: uuid(0), format: 'csv', productIds: exportIds }).success,
    ).toBe(false);
  });
});

