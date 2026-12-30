import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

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

import ExportsPage from './ExportsPage';

function renderExports() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/projects/proj-1/exports']}>
        <Routes>
          <Route path="/projects/:projectId/exports" element={<ExportsPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('Phase 3.20 — ExportsPage identity template fields', () => {
  beforeEach(() => {
    apiMock.mockReset();
    apiMock.mockImplementation(async (url: string) => {
      if (url === '/api/projects/proj-1') return { id: 'proj-1', name: 'Switchgear' };
      if (url.startsWith('/api/dashboard')) return { approvedProducts: 2, totalProducts: 2 };
      if (url === '/api/export-templates') return [];
      if (url === '/api/categories') return { items: [] };
      if (url.startsWith('/api/exports')) return [];
      return {};
    });
  });

  it('exposes Product family and Name resolution status columns in the custom template modal', async () => {
    const user = userEvent.setup();
    renderExports();

    await user.click(await screen.findByRole('button', { name: /New template/i }));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    expect(screen.getAllByText('Product family').length).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByText('Name resolution status').length).toBeGreaterThanOrEqual(2);
  });
});
