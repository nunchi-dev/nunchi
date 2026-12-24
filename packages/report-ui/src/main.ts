import './styles.css';
import { startDashboard } from './app.js';
import { readConfig } from './config.js';

/** The tab's sessionStorage, or none where the browser blocks it. */
function sessionStore(): Storage | undefined {
  try {
    return window.sessionStorage;
  } catch {
    return undefined;
  }
}

const root = document.getElementById('app');
if (root) {
  startDashboard(root, readConfig(import.meta.env), {
    location: window.location,
    languages: navigator.languages ?? [navigator.language],
    history: window.history,
    ...(sessionStore() ? { storage: sessionStore() as Storage } : {}),
  });
}
