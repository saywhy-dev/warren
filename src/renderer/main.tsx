import './lib/host-bridge';
import React from 'react';
import { createRoot } from 'react-dom/client';
import { ErrorBoundary } from './app/error-boundary';
import './globals.css';

const surface = new URLSearchParams(window.location.search).get('surface') ?? 'main';
document.documentElement.dataset.surface = surface;

async function loadSurfaceRoot(): Promise<React.ComponentType> {
  if (surface === 'overlay') return (await import('./app/overlay-root')).OverlayRoot;
  if (surface === 'popover') return (await import('./app/popover-root')).PopoverRoot;
  if (surface === 'tooltip') return (await import('./app/tooltip-root')).TooltipRoot;
  return (await import('./app/App')).App;
}

void loadSurfaceRoot().then((Root) => {
  createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
      <ErrorBoundary>
        <Root />
      </ErrorBoundary>
    </React.StrictMode>,
  );
});
