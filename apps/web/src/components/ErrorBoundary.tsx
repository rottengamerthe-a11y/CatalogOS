import { Component, type ErrorInfo, type ReactNode } from 'react';
import { AlertTriangle, RotateCcw } from 'lucide-react';

interface ErrorBoundaryProps {
  children: ReactNode;
  onReset?: () => void;
}

interface ErrorBoundaryState {
  hasError: boolean;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): ErrorBoundaryState {
    return { hasError: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('[ui.error_boundary]', {
      name: error.name,
      message: error.message,
      componentStack: info.componentStack,
    });
  }

  private handleReset = () => {
    this.setState({ hasError: false });
    this.props.onReset?.();
  };

  private handleReload = () => {
    window.location.reload();
  };

  render(): ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }

    return (
      <div
        role="alert"
        className="flex min-h-screen items-center justify-center bg-paper px-6 py-12 text-ink"
      >
        <div className="w-full max-w-md rounded-sm border border-line bg-surface p-6 shadow-sm">
          <div className="flex items-start gap-3">
            <div className="mt-0.5 rounded-sm border border-danger/20 bg-danger-soft p-2 text-danger">
              <AlertTriangle className="h-4 w-4" />
            </div>
            <div className="space-y-1.5">
              <h1 className="text-base font-semibold text-ink">Something went wrong</h1>
              <p className="text-xs leading-relaxed text-muted">
                An unexpected interface error occurred. Your saved catalogue data is unaffected. Try
                recovering the view or reload the page.
              </p>
            </div>
          </div>

          <div className="mt-5 flex items-center justify-end gap-2">
            <button
              type="button"
              onClick={this.handleReset}
              className="inline-flex items-center gap-1.5 rounded-sm border border-line bg-surface px-3 py-1.5 text-xs font-medium text-ink transition-colors hover:border-line-strong hover:bg-paper"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              Try again
            </button>
            <button
              type="button"
              onClick={this.handleReload}
              className="inline-flex items-center rounded-sm bg-ink px-3 py-1.5 text-xs font-medium text-surface transition-opacity hover:opacity-90"
            >
              Reload page
            </button>
          </div>
        </div>
      </div>
    );
  }
}
