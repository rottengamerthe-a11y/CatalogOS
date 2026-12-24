import type { NameResolutionStatus } from '@catalogos/shared';

export interface NameResolutionMeta {
  status: NameResolutionStatus;
  label: string;
  compactLabel: string;
  tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger' | 'info';
  description: string;
}

const META_BY_STATUS: Record<NameResolutionStatus, NameResolutionMeta> = {
  source_name: {
    status: 'source_name',
    label: 'Source name',
    compactLabel: 'Source',
    tone: 'success',
    description: 'Extracted directly from source document text.',
  },
  family_fallback: {
    status: 'family_fallback',
    label: 'Family fallback',
    compactLabel: 'Family fallback',
    tone: 'info',
    description: 'Name fell back to extracted product family/series context.',
  },
  placeholder_sku: {
    status: 'placeholder_sku',
    label: 'SKU placeholder',
    compactLabel: 'SKU placeholder',
    tone: 'warning',
    description: 'Temporary placeholder generated from SKU; manual review recommended.',
  },
  manual: {
    status: 'manual',
    label: 'Manual correction',
    compactLabel: 'Manual',
    tone: 'accent',
    description: 'Manually corrected by a user; preserved across re-ingestion.',
  },
};

export function getNameResolutionMeta(status?: NameResolutionStatus | null): NameResolutionMeta {
  return META_BY_STATUS[status ?? 'source_name'] ?? META_BY_STATUS.source_name;
}
