import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const apiMock = vi.hoisted(() => vi.fn());
const toastMock = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn() }));

vi.mock('@/lib/api', () => ({
  api: apiMock,
}));
vi.mock('@/lib/toast', () => ({ toast: toastMock }));

import ProductsPage from './ProductsPage';

function renderProducts(initialEntry = '/projects/proj-1/products') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[initialEntry]}>
        <Routes>
          <Route path="/projects/:projectId/products" element={<ProductsPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('Phase 3.21 — ProductsPage identity filtering', () => {
  beforeEach(() => {
    apiMock.mockReset();
    apiMock.mockImplementation(async (url: string) => {
      if (url === '/api/projects/proj-1') return { id: 'proj-1', name: 'Switchgear' };
      if (url === '/api/categories') return { items: [] };
      if (url.startsWith('/api/projects/proj-1/products')) {
        return {
          items: [
            {
              id: 'p1',
              organizationId: 'org-1',
              projectId: 'proj-1',
              sku: '420299',
              name: 'DPX3 250 Isolating Switch 3P',
              description: null,
              brand: 'Legrand',
              category: 'Circuit breakers',
              categoryId: null,
              productFamily: 'DPX3 250 TM',
              nameResolutionStatus: 'manual',
              status: 'needs_review',
              confidence: 0.95,
              completeness: 80,
              approvedAt: null,
              createdAt: '2026-12-01T00:00:00.000Z',
              updatedAt: '2026-12-01T00:00:00.000Z',
              attributeCount: 2,
              openIssues: 0,
              criticalIssues: 0,
              evidence: {
                verified: 2,
                unverified: 0,
                conflict: 0,
                approved: 0,
                rejected: 0,
                missing: 0,
                total: 2,
                potentialDuplicate: false,
                extractionMethods: ['deterministic'],
              },
            },
          ],
          total: 1,
          page: 1,
          pageSize: 25,
          categories: ['Circuit breakers'],
          productFamilies: ['DPX3 250 TM', 'EasyPact EZC100'],
        };
      }
      return {};
    });
  });

  it('filters by productFamily and nameResolutionStatus and clears filters cleanly', async () => {
    const user = userEvent.setup();
    renderProducts();

    expect(await screen.findByText('DPX3 250 Isolating Switch 3P')).toBeInTheDocument();
    expect(screen.getByText('Manual')).toBeInTheDocument();
    expect(screen.getByText('Family: DPX3 250 TM')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /filters/i }));

    const familySelect = screen.getByLabelText('Filter by product family');
    const identitySelect = screen.getByLabelText('Filter by identity status');

    await user.selectOptions(familySelect, 'DPX3 250 TM');
    await user.selectOptions(identitySelect, 'manual');

    await waitFor(() => {
      const urls = apiMock.mock.calls.map(([u]) => String(u));
      expect(
        urls.some(
          (u) =>
            u.includes('/api/projects/proj-1/products') &&
            u.includes('productFamily=DPX3+250+TM') &&
            u.includes('nameResolutionStatus=manual'),
        ),
      ).toBe(true);
    });

    await user.click(screen.getByRole('button', { name: 'Clear filters' }));
    await waitFor(() => {
      const lastProductsCall = [...apiMock.mock.calls]
        .map(([u]) => String(u))
        .filter((u) => u.startsWith('/api/projects/proj-1/products'))
        .pop();
      expect(lastProductsCall).toBeTruthy();
      expect(lastProductsCall).not.toContain('productFamily=');
      expect(lastProductsCall).not.toContain('nameResolutionStatus=');
    });
  });
});
