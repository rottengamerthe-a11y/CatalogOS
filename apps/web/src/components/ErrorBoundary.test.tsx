import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ErrorBoundary } from './ErrorBoundary';

function Boom({ shouldThrow }: { shouldThrow: boolean }) {
  if (shouldThrow) {
    throw new Error('Simulated render crash');
  }
  return <div>Workspace healthy</div>;
}

describe('ErrorBoundary', () => {
  it('renders fallback UI on child render error and recovers when Try again is clicked', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const onReset = vi.fn();
    let shouldThrow = true;

    const { rerender } = render(
      <ErrorBoundary onReset={onReset}>
        <Boom shouldThrow={shouldThrow} />
      </ErrorBoundary>,
    );

    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(screen.getByText('Something went wrong')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Reload page/i })).toBeInTheDocument();

    shouldThrow = false;
    rerender(
      <ErrorBoundary onReset={onReset}>
        <Boom shouldThrow={shouldThrow} />
      </ErrorBoundary>,
    );

    await userEvent.click(screen.getByRole('button', { name: /Try again/i }));
    expect(onReset).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Workspace healthy')).toBeInTheDocument();

    errorSpy.mockRestore();
  });
});
