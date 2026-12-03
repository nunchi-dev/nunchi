import './styles.css';
import { startDashboard } from './app.js';
import { readConfig } from './config.js';

const root = document.getElementById('app');
if (root) {
  startDashboard(root, readConfig(import.meta.env), {
    location: window.location,
    languages: navigator.languages ?? [navigator.language],
    history: window.history,
  });
}
