import './styles.css';
import { startApp } from './app.js';
import { readConfig } from './config.js';

const root = document.getElementById('app');
if (root) {
  startApp(root, readConfig(import.meta.env), {
    location: window.location,
    languages: navigator.languages ?? [navigator.language],
    userAgent: navigator.userAgent,
    history: window.history,
  });
}
