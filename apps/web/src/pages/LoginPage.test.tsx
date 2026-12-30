import { MemoryRouter } from 'react-router-dom';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const authMock = vi.hoisted(() => ({
  login: vi.fn(),
}));

vi.mock('@/lib/auth', () => ({ useAuth: () => authMock }));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));

describe('LoginPage', () => {
  beforeEach(() => {
    authMock.login.mockReset();
    authMock.login.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('shows demo accounts in development and populates credentials on click', async () => {
    vi.stubEnv('DEV', true);
    vi.resetModules();
    const { default: LoginPage } = await import('./LoginPage');

    const user = userEvent.setup();
    render(
      <MemoryRouter>
        <LoginPage />
      </MemoryRouter>,
    );

    expect(screen.getByText('Pilot demo accounts')).toBeInTheDocument();
    expect(screen.getByText('demo@nordkraft.de')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /Manufacturer workspace/i }));
    await user.click(screen.getByRole('button', { name: /Sign in/i }));

    expect(authMock.login).toHaveBeenCalledWith('demo@nordkraft.de', 'demo1234');
  });

  it('hides demo accounts in production while preserving normal login', async () => {
    vi.stubEnv('DEV', false);
    vi.resetModules();
    const { default: LoginPage } = await import('./LoginPage');

    const user = userEvent.setup();
    render(
      <MemoryRouter>
        <LoginPage />
      </MemoryRouter>,
    );

    expect(screen.queryByText('Pilot demo accounts')).not.toBeInTheDocument();
    expect(screen.queryByText('demo@nordkraft.de')).not.toBeInTheDocument();
    expect(screen.queryByText('operator@catalogos.io')).not.toBeInTheDocument();

    await user.type(screen.getByLabelText('Work email'), 'engineer@acme.com');
    await user.type(screen.getByLabelText('Password'), 'SecretPass123!');
    await user.click(screen.getByRole('button', { name: /Sign in/i }));

    expect(authMock.login).toHaveBeenCalledWith('engineer@acme.com', 'SecretPass123!');
  });
});
