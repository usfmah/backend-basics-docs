import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './styles/theme.css';
import { App } from './App';

if(!location.search && /^#\/lesson\/\d{2}-/.test(location.hash))location.replace("?archive"+location.hash)
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
