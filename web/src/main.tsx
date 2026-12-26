import { Component, StrictMode, type ErrorInfo, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import './index.css';
import App from './App';

class RootErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('KOMA UI error boundary caught:', error, info);
  }

  render() {
    if (this.state.error) {
      return (
        <div className="min-h-screen flex items-center justify-center p-6 surface">
          <div className="panel-card max-w-md w-full p-6 space-y-4 text-xs">
            <div className="flex items-center gap-2">
              <span className="dot-error" />
              <span className="font-bold text-sm">UI Runtime Error</span>
            </div>
            <p className="ink-soft leading-relaxed">
              KOMA encountered an unexpected rendering error. Your server connections and local database remain intact.
            </p>
            <pre className="p-3 rounded-lg surface-alt border hairline mono text-[11px] overflow-x-auto whitespace-pre-wrap break-words">
              {this.state.error.message}
            </pre>
            <div className="flex justify-end">
              <button
                type="button"
                onClick={() => {
                  this.setState({ error: null });
                  window.location.reload();
                }}
                className="btn-accent px-4 py-2 text-xs cursor-pointer"
              >
                Reload Console
              </button>
            </div>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <RootErrorBoundary>
      <App />
    </RootErrorBoundary>
  </StrictMode>,
);
