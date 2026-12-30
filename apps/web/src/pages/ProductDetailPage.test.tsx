import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProductDetailResponse } from '@/lib/types';

const apiMock = vi.hoisted(() => vi.fn());
const toastMock = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn() }));

vi.mock('@/lib/api', () => ({
  api: apiMock,
  ApiError: class ApiError extends Error {
    status: number;
    constructor(message: string, status = 400) {
      super(message);
      this.status = status;
    }
  },
}));
vi.mock('@/lib/toast', () => ({ toast: toastMock }));
vi.mock('@/lib/auth', () => ({
  useAuth: () => ({
    hasRole: () => true,
    isInternal: false,
  }),
}));

import ProductDetailPage from './ProductDetailPage';

function makeDetail(overrides: Partial<ProductDetailResponse> = {}): ProductDetailResponse {
  return {
    id: 'prod-1',
    organizationId: 'org-1',
    projectId: 'proj-1',
    sku: 'NSX100F',
    name: 'Compact NSX100F MCCB',
    description: 'Molded case circuit breaker 100A',
    brand: 'Schneider Electric',
    category: 'MCCB',
    categoryId: null,
    productFamily: 'Compact NSX100',
    nameResolutionStatus: 'source_name',
    status: 'needs_review',
    confidence: 0.95,
    completeness: 0.85,
    approvedAt: null,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    evidence: {
      verified: 2,
      unverified: 0,
      conflict: 1,
      approved: 0,
      rejected: 0,
      missing: 0,
      total: 3,
      potentialDuplicate: false,
      extractionMethods: ['deterministic'],
    },
    attributeCount: 3,
    openIssues: 0,
    criticalIssues: 0,
    missingRequired: [],
    duplicateCandidates: [],
    classification: null,
    history: [],
    allowedAttributes: [
      { key: 'breaking_capacity', label: 'Breaking capacity', group: 'electrical', unit: 'kA', dataType: 'number' },
      { key: 'current', label: 'Rated current', group: 'electrical', unit: 'A', dataType: 'number' },
    ],
    attributes: [
      {
        id: 'attr-240',
        productId: 'prod-1',
        key: 'breaking_capacity',
        label: 'Breaking capacity',
        group: 'electrical',
        value: '25',
        unit: 'kA',
        dataType: 'number',
        conditions: { voltage: '240 V' },
        conditionSignature: 'voltage=240 V',
        confidence: 0.96,
        status: 'approved',
        sourceId: 'src-240-1',
        rawValue: '25 kA',
        sourceContext: '240 V: 25 kA',
        extractionMethod: 'deterministic',
        provider: null,
        evidenceStatus: 'verified',
        valueSource: 'manual',
        manualValue: '25',
        manualEditedBy: 'user-1',
        manualEditedAt: '2026-12-01T00:00:00.000Z',
        sourceFileName: 'schneider.pdf',
        sourceLocator: { page: 12, row: 3 },
        updatedAt: '2026-12-01T00:00:00.000Z',
      },
      {
        id: 'attr-480',
        productId: 'prod-1',
        key: 'breaking_capacity',
        label: 'Breaking capacity',
        group: 'electrical',
        value: '18',
        unit: 'kA',
        dataType: 'number',
        conditions: { voltage: '480 V' },
        conditionSignature: 'voltage=480 V',
        confidence: 0.95,
        status: 'extracted',
        sourceId: 'src-480-1',
        rawValue: '18 kA',
        sourceContext: '480 V: 18 kA',
        extractionMethod: 'deterministic',
        provider: null,
        evidenceStatus: 'conflict',
        valueSource: 'evidence',
        manualValue: null,
        manualEditedBy: null,
        manualEditedAt: null,
        sourceFileName: 'schneider.pdf',
        sourceLocator: { page: 12, row: 4 },
        updatedAt: '2026-12-01T00:00:00.000Z',
      },
      {
        id: 'attr-cur',
        productId: 'prod-1',
        key: 'current',
        label: 'Rated current',
        group: 'electrical',
        value: '100',
        unit: 'A',
        dataType: 'number',
        conditions: null,
        conditionSignature: '',
        confidence: 0.98,
        status: 'extracted',
        sourceId: 'src-cur-1',
        rawValue: '100 A',
        sourceContext: null,
        extractionMethod: 'deterministic',
        provider: null,
        evidenceStatus: 'verified',
        valueSource: 'evidence',
        manualValue: null,
        manualEditedBy: null,
        manualEditedAt: null,
        sourceFileName: 'schneider.pdf',
        sourceLocator: { page: 12, row: 1 },
        updatedAt: '2026-12-01T00:00:00.000Z',
      },
    ],
    sources: [
      {
        id: 'src-240-1',
        productId: 'prod-1',
        fileId: 'file-1',
        fileName: 'schneider.pdf',
        locator: { page: 12, row: 3 },
        rawValue: '25 kA',
        normalizedValue: '25',
        unit: 'kA',
        field: 'breaking_capacity',
        fieldLabel: 'Breaking capacity',
        conditionSignature: 'voltage=240 V',
        sourceContext: '240 V: 25 kA',
        extractionMethod: 'deterministic',
        provider: null,
        evidenceStatus: 'verified',
        jobId: 'job-1',
        confidence: 0.96,
        reviewedBy: null,
        reviewedAt: null,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
      },
      {
        id: 'src-240-2',
        productId: 'prod-1',
        fileId: 'file-2',
        fileName: 'schneider-summary.pdf',
        locator: { page: 22, row: 1 },
        rawValue: '25 kA',
        normalizedValue: '25',
        unit: 'kA',
        field: 'breaking_capacity',
        fieldLabel: 'Breaking capacity',
        conditionSignature: 'voltage=240 V',
        sourceContext: '240 V: 25 kA',
        extractionMethod: 'deterministic',
        provider: null,
        evidenceStatus: 'verified',
        jobId: 'job-2',
        confidence: 0.95,
        reviewedBy: null,
        reviewedAt: null,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
      },
    ],
    issues: [],
    ...overrides,
  };
}

function renderPage() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={['/projects/proj-1/products/prod-1']}>
        <Routes>
          <Route path="/projects/:projectId/products/:productId" element={<ProductDetailPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('Phase 2.17-R2-C.2.4 — Condition-Aware ProductDetailPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    const detail = makeDetail();
    apiMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/products/prod-1' && (!init || !init.method || init.method === 'GET')) return detail;
      if (url === '/api/categories') return { items: [] };
      if (url === '/api/products/prod-1' && init?.method === 'PATCH') return { ok: true };
      return {};
    });
  });

  it('renders same-key condition rows separately with condition chips, explicit Unconditioned, manual badge, conflict badge, and multi-claim link', async () => {
    renderPage();

    expect(await screen.findByText('Compact NSX100F MCCB')).toBeInTheDocument();
    expect(screen.getAllByText('Breaking capacity')).toHaveLength(2);
    expect(screen.getByText('240 V')).toBeInTheDocument();
    expect(screen.getByText('480 V')).toBeInTheDocument();
    expect(screen.getByText('Unconditioned')).toBeInTheDocument();
    expect(screen.getByText('manual')).toBeInTheDocument();
    expect(screen.getByText('conflict')).toBeInTheDocument();
    expect(screen.getByText('+1 more claim')).toBeInTheDocument();
  });

  it('edits exact condition by attribute.id and conditionSignature without touching sibling, and surfaces API errors safely', async () => {
    const user = userEvent.setup();
    renderPage();

    const edit240 = await screen.findByRole('button', { name: 'Edit Breaking capacity (240 V)' });
    await user.click(edit240);

    const inputs = screen.getAllByDisplayValue('25');
    await user.clear(inputs[0]!);
    await user.type(inputs[0]!, '36');
    await user.click(screen.getByRole('button', { name: 'Save attribute' }));

    await waitFor(() => {
      const patchCall = apiMock.mock.calls.find(
        ([u, init]) => u === '/api/products/prod-1' && (init as RequestInit | undefined)?.method === 'PATCH',
      );
      expect(patchCall).toBeTruthy();
      const body = (patchCall![1] as { body: { attributes: unknown[] } }).body;
      expect(body.attributes).toEqual([
        {
          id: 'attr-240',
          key: 'breaking_capacity',
          conditionSignature: 'voltage=240 V',
          value: '36',
          unit: 'kA',
        },
      ]);
    });

    // Verify stale/ambiguous error response triggers toast.error
    apiMock.mockImplementationOnce(async () => {
      throw new Error('Stale attribute');
    });
    await user.click(screen.getByRole('button', { name: 'Edit Breaking capacity (480 V)' }));
    await user.click(screen.getByRole('button', { name: 'Save attribute' }));
    await waitFor(() => {
      expect(toastMock.error).toHaveBeenCalled();
    });
  });

  it('allows adding a new condition variant for an existing key via Add attribute modal', async () => {
    const user = userEvent.setup();
    renderPage();

    await user.click(await screen.findByRole('button', { name: 'Add attribute' }));
    const dialog = await screen.findByRole('dialog');
    await user.selectOptions(within(dialog).getByRole('combobox', { name: /Attribute/i }), 'breaking_capacity');
    fireEvent.change(document.getElementById('new-attribute-value')!, { target: { value: '10' } });
    fireEvent.change(document.getElementById('new-attribute-voltage')!, { target: { value: '690 V' } });

    const submitBtn = within(dialog).getByRole('button', { name: 'Add attribute' });
    expect(submitBtn).toBeEnabled();
    await user.click(submitBtn);

    await waitFor(() => {
      const patchCall = apiMock.mock.calls.find(
        ([u, init]) => u === '/api/products/prod-1' && (init as RequestInit | undefined)?.method === 'PATCH',
      );
      expect(patchCall).toBeTruthy();
      const body = (patchCall![1] as { body: { attributes: unknown[] } }).body;
      expect(body.attributes).toEqual([
        {
          key: 'breaking_capacity',
          value: '10',
          unit: 'kA',
          conditions: { voltage: '690 V' },
        },
      ]);
    });
  });

  it('displays all 4 nameResolutionStatus badges and allows editing productFamily independently of category', async () => {
    const user = userEvent.setup();
    const cases: Array<{ status: ProductDetailResponse['nameResolutionStatus']; label: string }> = [
      { status: 'source_name', label: 'Source name' },
      { status: 'family_fallback', label: 'Family fallback' },
      { status: 'placeholder_sku', label: 'SKU placeholder' },
      { status: 'manual', label: 'Manual correction' },
    ];

    for (const entry of cases) {
      apiMock.mockImplementationOnce(async (url: string) => {
        if (url === '/api/products/prod-1') {
          return makeDetail({ nameResolutionStatus: entry.status, productFamily: 'EasyPact EZC100' });
        }
        if (url === '/api/categories') return { items: [] };
        if (url === '/api/products/prod-1/duplicates') return { items: [] };
        return {};
      });
      const { unmount } = renderPage();
      expect(await screen.findByText(entry.label)).toBeInTheDocument();
      expect(screen.getByText('Family: EasyPact EZC100')).toBeInTheDocument();
      unmount();
    }

    renderPage();
    const familyInput = await screen.findByLabelText(/Product family/i);
    await user.clear(familyInput);
    await user.type(familyInput, 'Compact NSX100F');
    await user.click(screen.getByRole('button', { name: 'Save changes' }));

    await waitFor(() => {
      const patchCall = apiMock.mock.calls.find(
        ([u, init]) => u === '/api/products/prod-1' && (init as RequestInit | undefined)?.method === 'PATCH',
      );
      expect(patchCall).toBeTruthy();
      expect((patchCall![1] as { body: Record<string, unknown> }).body).toEqual({
        productFamily: 'Compact NSX100F',
      });
    });
  });

  it('displays approval/export blockers and allows verifying an unverified attribute without converting it to manual', async () => {
    const user = userEvent.setup();
    const detail = makeDetail();
    detail.attributes = [
      ...detail.attributes,
      {
        id: 'attr-unv',
        productId: 'prod-1',
        key: 'current',
        label: 'Rated current',
        group: 'electrical',
        value: '100',
        unit: 'A',
        dataType: 'number',
        conditions: null,
        conditionSignature: '',
        confidence: 0.9,
        status: 'extracted',
        sourceId: 'src-unv',
        rawValue: '100 A',
        sourceContext: '100 A',
        extractionMethod: 'deterministic',
        provider: null,
        evidenceStatus: 'unverified',
        valueSource: 'evidence',
        manualValue: null,
        manualEditedBy: null,
        manualEditedAt: null,
        sourceFileName: 'schneider.pdf',
        sourceLocator: { page: 12, row: 4 },
        updatedAt: '2026-12-01T00:00:00.000Z',
      },
    ];
    apiMock.mockImplementation(async (url: string) => {
      if (url === '/api/products/prod-1') return detail;
      if (url === '/api/categories') return { items: [] };
      if (url === '/api/products/prod-1/duplicates') return { items: [] };
      return { ok: true };
    });

    renderPage();
    expect(await screen.findByText(/Approval & export blocked:/i)).toBeInTheDocument();
    expect(screen.getByText(/unverified technical attribute/i)).toBeInTheDocument();

    const verifyBtn = screen.getByRole('button', { name: 'Verify Rated current' });
    await user.click(verifyBtn);

    await waitFor(() => {
      expect(apiMock).toHaveBeenCalledWith(
        '/api/products/prod-1/attributes/attr-unv/verify',
        expect.objectContaining({ method: 'POST' }),
      );
    });
  });
});
