import { StrictMode, Component, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import './index.css';
import { GateAccess } from './components/layout/GateAccess.tsx';
import { watchTokenLinks } from './lib/sign-in-link';
import { isChunkLoadError, reloadForStaleChunk } from './lib/chunk-reload';

watchTokenLinks();

window.addEventListener('vite:preloadError', (event) => {
  if (reloadForStaleChunk()) event.preventDefault();
});

class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null; reloading: boolean }> {
  state = { error: null as Error | null, reloading: false };

  static getDerivedStateFromError(error: Error) {
    return { error, reloading: isChunkLoadError(error) };
  }

  componentDidCatch(error: Error) {
    if (isChunkLoadError(error) && !reloadForStaleChunk()) {
      this.setState({ reloading: false });
    }
  }

  render() {
    if (this.state.reloading) {
      return (
        <div className="flex min-h-dvh items-center justify-center bg-background p-6 text-sm text-muted-foreground">
          Updating Gate…
        </div>
      );
    }
    if (this.state.error) {
      const stale = isChunkLoadError(this.state.error);
      return (
        <div className="flex min-h-dvh items-center justify-center bg-background p-6">
          <div className="w-full max-w-md space-y-3 rounded-md border bg-card p-5 text-card-foreground">
            <h1 className="text-base font-semibold">{stale ? 'Gate was updated' : 'Something went wrong'}</h1>
            <p className="text-sm text-muted-foreground">
              {stale
                ? 'A newer version of Gate is running on the server. Reload the page to load the updated app.'
                : this.state.error.message}
            </p>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="inline-flex h-9 items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:bg-primary/90"
            >
              Reload page
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary>
      <GateAccess />
    </ErrorBoundary>
  </StrictMode>,
);
