import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { App } from './App';
import './styles.css';

const appRoot = document.getElementById('appRoot');
if (!appRoot) {
  throw new Error('The React application mount point is missing from index.html.');
}

flushSync(() => createRoot(appRoot).render(<App />));
