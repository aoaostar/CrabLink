import React, { useEffect } from 'react';
import ReactDOM from 'react-dom/client';
import { Toaster } from '@/components/ui/toast';
import { TooltipProvider } from '@/components/ui/tooltip';
import App from './App';
import ErrorBoundary from './components/ErrorBoundary';
import { revealMainWindowAfterMount } from './nativeWindow';
import './styles.css';

function Root() {
  useEffect(() => revealMainWindowAfterMount(), []);

  return (
    <ErrorBoundary>
      <TooltipProvider>
        <Toaster>
          <App />
        </Toaster>
      </TooltipProvider>
    </ErrorBoundary>
  );
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <Root />
  </React.StrictMode>,
);
