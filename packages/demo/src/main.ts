import './styles.css';
import { startApp, type VisitChannel } from './app.js';
import { readConfig } from './config.js';

/** The tabs of this browser, over a BroadcastChannel; none where the browser has none. */
function visitChannel(): VisitChannel | undefined {
  if (typeof BroadcastChannel !== 'function') return undefined;
  const channel = new BroadcastChannel('nunchi-demo');
  return {
    deleted: () => channel.postMessage('visit-deleted'),
    onDeleted(listener) {
      const onMessage = (event: MessageEvent) => {
        if (event.data === 'visit-deleted') listener();
      };
      channel.addEventListener('message', onMessage);
      return () => channel.removeEventListener('message', onMessage);
    },
  };
}

const root = document.getElementById('app');
if (root) {
  const visits = visitChannel();
  startApp(root, readConfig(import.meta.env), {
    location: window.location,
    languages: navigator.languages ?? [navigator.language],
    userAgent: navigator.userAgent,
    history: window.history,
    ...(visits ? { visits } : {}),
  });
}
