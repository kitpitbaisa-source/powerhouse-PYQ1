import {StrictMode} from 'react';
import {createRoot} from 'react-dom/client';
import App from './App.tsx';
import './index.css';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
    {/* Auto-appearing "Add to home screen" banner disabled for now (src/features/InstallHint.tsx).
        Install steps remain available from the user menu. */}
  </StrictMode>,
);
