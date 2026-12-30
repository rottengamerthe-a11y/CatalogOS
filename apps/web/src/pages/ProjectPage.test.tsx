import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const apiMock = vi.hoisted(() => vi.fn());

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
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock('@/lib/auth', () => ({
  useAuth: () => ({
    hasRole: () => true,
    isInternal: false,
  }),
}));

import ProjectPage from './ProjectPage';

describe('Phase 2.95 — ProjectPage partial, zero-product, and failed job outcomes', () => {
  beforeEach(() => {
    apiMock.mockReset();
    apiMock.mockImplementation(async (path: string) => {
      if (path.endsWith('/files')) {
        return [
          {
            id: 'f-zero',
            fileName: 'unrecognized.pdf',
            checksum: 'aaaa1111bbbb2222',
            sizeBytes: 1024,
            status: 'processed',
            createdAt: new Date().toISOString(),
          },
          {
            id: 'f-partial',
            fileName: 'partial.pdf',
            checksum: 'cccc3333dddd4444',
            sizeBytes: 2048,
            status: 'processed',
            createdAt: new Date().toISOString(),
          },
          {
            id: 'f-failed',
            fileName: 'broken.pdf',
            checksum: 'eeee5555ffff6666',
            sizeBytes: 512,
            status: 'failed',
            errorMessage: 'Corrupt PDF stream',
            createdAt: new Date().toISOString(),
          },
        ];
      }
      if (path.endsWith('/jobs')) {
        return [
          {
            id: 'j-zero',
            fileId: 'f-zero',
            status: 'completed',
            stage: 'complete',
            progress: 100,
            stats: {
              format: 'pdf',
              pages: 2,
              recognized: false,
              outcomeKind: 'zero_products',
              reviewRequired: true,
              productsCreated: 0,
              productsUpdated: 0,
              productsUnchanged: 0,
              warnings: ['First warning', 'Second warning'],
            },
          },
          {
            id: 'j-partial',
            fileId: 'f-partial',
            status: 'completed',
            stage: 'complete',
            progress: 100,
            stats: {
              format: 'pdf',
              pages: 4,
              recognized: true,
              outcomeKind: 'partial_with_warnings',
              reviewRequired: true,
              productsCreated: 12,
              productsUpdated: 0,
              productsUnchanged: 0,
              warnings: ['Partial warning A', 'Partial warning B'],
            },
          },
          {
            id: 'j-failed',
            fileId: 'f-failed',
            status: 'failed',
            stage: 'failed',
            progress: 20,
            error: 'Corrupt PDF stream',
          },
        ];
      }
      if (path.endsWith('/validation-summary')) {
        return { critical: 0, warning: 0, info: 0, total: 0 };
      }
      return {
        id: 'proj-1',
        name: 'Test Project',
        status: 'draft',
        description: null,
        counts: { files: 3, products: 12, openIssues: 0 },
      };
    });
  });

  it('distinguishes zero-product, partial-with-warnings, and failed outcomes and renders all warnings', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={['/projects/proj-1']}>
          <Routes>
            <Route path="/projects/:projectId" element={<ProjectPage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    await waitFor(() => expect(screen.getByText('unrecognized.pdf')).toBeInTheDocument());
    expect(screen.getByText('zero products')).toBeInTheDocument();
    expect(screen.getByText('needs review')).toBeInTheDocument();
    expect(screen.getByText(/No product records were recognised/i)).toBeInTheDocument();
    expect(screen.getByText(/Partial extraction — manual review required/i)).toBeInTheDocument();
    expect(screen.getByText('First warning')).toBeInTheDocument();
    expect(screen.getByText('Second warning')).toBeInTheDocument();
    expect(screen.getByText('Partial warning A')).toBeInTheDocument();
    expect(screen.getByText('Partial warning B')).toBeInTheDocument();
    expect(screen.getAllByText('Corrupt PDF stream').length).toBeGreaterThanOrEqual(1);
  });

  it('renders clean completed jobs and legacy persisted jobs (without outcomeKind/reviewRequired/recognized/entityAssembly) safely', async () => {
    apiMock.mockImplementation(async (path: string) => {
      if (path.endsWith('/files')) {
        return [
          {
            id: 'f-clean',
            fileName: 'clean.pdf',
            checksum: '1111222233334444',
            sizeBytes: 1024,
            status: 'processed',
            createdAt: new Date().toISOString(),
          },
          {
            id: 'f-legacy-ok',
            fileName: 'legacy-ok.xlsx',
            checksum: '5555666677778888',
            sizeBytes: 2048,
            status: 'processed',
            createdAt: new Date().toISOString(),
          },
        ];
      }
      if (path.endsWith('/jobs')) {
        return [
          {
            id: 'j-clean',
            fileId: 'f-clean',
            status: 'completed',
            stage: 'complete',
            progress: 100,
            stats: {
              format: 'pdf',
              pages: 2,
              recognized: true,
              outcomeKind: 'completed',
              reviewRequired: false,
              productsCreated: 8,
              productsUpdated: 0,
              productsUnchanged: 0,
              warnings: [],
            },
          },
          {
            id: 'j-legacy-ok',
            fileId: 'f-legacy-ok',
            status: 'completed',
            stage: 'complete',
            progress: 100,
            stats: {
              format: 'xlsx',
              rowCount: 10,
              productsCreated: 10,
              productsUpdated: 0,
            },
          },
        ];
      }
      if (path.endsWith('/validation-summary')) {
        return { critical: 0, warning: 0, info: 0, total: 0 };
      }
      return {
        id: 'proj-1',
        name: 'Test Project',
        status: 'draft',
        description: null,
        counts: { files: 2, products: 18, openIssues: 0 },
      };
    });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={['/projects/proj-1']}>
          <Routes>
            <Route path="/projects/:projectId" element={<ProjectPage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    await waitFor(() => expect(screen.getByText('clean.pdf')).toBeInTheDocument());
    expect(screen.getByText('legacy-ok.xlsx')).toBeInTheDocument();
    expect(screen.getByText(/8 created · 0 updated/)).toBeInTheDocument();
    expect(screen.getByText(/10 created · 0 updated/)).toBeInTheDocument();
    expect(screen.queryByText('zero products')).not.toBeInTheDocument();
    expect(screen.queryByText('needs review')).not.toBeInTheDocument();
  });
});
