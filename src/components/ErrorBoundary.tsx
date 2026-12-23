import React from 'react';
import { AlertTriangle, RotateCw } from 'lucide-react';

interface ErrorBoundaryProps {
  scope?: string;
  children: React.ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
}

export class ErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  constructor(props: ErrorBoundaryProps) {
    super(props);
    this.state = { hasError: false, message: '' };
  }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return {
      hasError: true,
      message: error?.message || 'An unexpected interface error occurred.',
    };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    console.error(`[ErrorBoundary:${this.props.scope || 'app'}]`, error, info.componentStack);
  }

  render() {
    if (!this.state.hasError) {
      return this.props.children;
    }
    return (
      <div
        role="alert"
        className="flex min-h-[240px] flex-col items-center justify-center gap-4 bg-canvas p-6 text-center text-ink"
      >
        <div className="w-full max-w-md rounded-xl border border-line bg-surface p-6 text-left">
          <div className="flex items-center gap-2.5 text-err">
            <AlertTriangle className="h-5 w-5 shrink-0" aria-hidden="true" />
            <h2 className="text-base font-semibold text-ink">
              Something went wrong in {this.props.scope || 'UADE'}
            </h2>
          </div>
          <p className="mt-3 text-sm leading-relaxed text-muted">
            <strong className="text-ink">What happened:</strong> {this.state.message}
          </p>
          <p className="mt-2 text-sm leading-relaxed text-muted">
            <strong className="text-ink">What to do next:</strong> Retry this view. Any unsaved code edits remain stored
            in your local browser drafts.
          </p>
          <div className="mt-5 flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => this.setState({ hasError: false, message: '' })}
              className="inline-flex min-h-[48px] items-center gap-2 rounded-lg bg-accent px-5 text-sm font-semibold text-accent-ink hover:bg-accent-hover"
            >
              <RotateCw className="h-4 w-4" aria-hidden="true" />
              Retry view
            </button>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="inline-flex min-h-[48px] items-center rounded-lg border border-line bg-elevated px-5 text-sm font-medium text-ink hover:border-accent"
            >
              Reload app
            </button>
          </div>
        </div>
      </div>
    );
  }
}
