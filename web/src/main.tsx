import React from 'react';
import { createRoot } from 'react-dom/client';
import { AlertTriangle, Copy, RotateCcw } from 'lucide-react';
import { App } from './App';
import './styles/index.css';

interface ErrorBoundaryState {
  error: Error | null;
  copied: boolean;
}

class GlassboxErrorBoundary extends React.Component<
  { children: React.ReactNode },
  ErrorBoundaryState
> {
  override state: ErrorBoundaryState = { error: null, copied: false };

  static getDerivedStateFromError(error: Error): Partial<ErrorBoundaryState> {
    return { error };
  }

  override componentDidCatch(error: Error, info: React.ErrorInfo): void {
    console.error('[Glassbox Studio] Unhandled UI error:', error, info.componentStack);
  }

  private handleCopyError = () => {
    const err = this.state.error;
    if (!err) return;
    const text = `${err.name}: ${err.message}\n\n${err.stack || ''}`;
    navigator.clipboard?.writeText(text);
    this.setState({ copied: true });
    setTimeout(() => this.setState({ copied: false }), 1800);
  };

  override render() {
    if (this.state.error) {
      return (
        <div className="min-h-screen bg-[#07090e] text-slate-100 flex items-center justify-center p-6">
          <div
            role="alert"
            className="w-full max-w-lg rounded-2xl border border-rose-500/35 bg-[#0c1018] shadow-2xl p-6 space-y-4"
          >
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-xl bg-rose-500/15 border border-rose-500/35 flex items-center justify-center shrink-0">
                <AlertTriangle className="w-5 h-5 text-rose-400" />
              </div>
              <div>
                <h1 className="text-base font-semibold text-white">
                  Glassbox Studio encountered an unexpected error
                </h1>
                <p className="text-xs text-slate-400 mt-0.5">
                  Your local proxy and SQLite traces are unaffected. Reload to recover the UI.
                </p>
              </div>
            </div>

            <pre className="rounded-xl bg-slate-950 border border-slate-800 p-3 text-xs font-mono text-rose-200 overflow-auto max-h-48 whitespace-pre-wrap break-words">
              {this.state.error.message || String(this.state.error)}
              {this.state.error.stack ? `\n\n${this.state.error.stack}` : ''}
            </pre>

            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={this.handleCopyError}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-slate-900 hover:bg-slate-800 text-slate-200 border border-slate-700 cursor-pointer"
              >
                <Copy className="w-3.5 h-3.5" />
                {this.state.copied ? 'Copied Error' : 'Copy Error'}
              </button>
              <button
                type="button"
                onClick={() => window.location.reload()}
                className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-lg text-xs font-semibold bg-cyan-500 hover:bg-cyan-400 text-slate-950 cursor-pointer"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                Reload Studio
              </button>
            </div>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}

const rootEl = document.getElementById('root');
if (rootEl) {
  createRoot(rootEl).render(
    <React.StrictMode>
      <GlassboxErrorBoundary>
        <App />
      </GlassboxErrorBoundary>
    </React.StrictMode>,
  );
}
