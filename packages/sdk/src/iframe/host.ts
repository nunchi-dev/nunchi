import { readProp } from '../core/read.js';
import type { RunReport } from '../core/types.js';
import { type Limit, timeout } from '../workers/limit.js';
import type { RunRequest, RunResponse } from '../workers/protocol.js';

/** URL of the iframe probe module, next to this file in the published package. */
export function defaultIframeScriptUrl(): string {
  return new URL('./probe.js', import.meta.url).href;
}

/**
 * How long after the iframe's `load` the probe may take to say it is ready. Its module script is
 * deferred, so it has usually run by `load`; a probe still silent this long after did not start
 * (most often the page's Content Security Policy or CORS blocked its script), and the run ends
 * instead of waiting for the load limit. Three seconds, not one: a freshly started WebKit, busy
 * with the page's own work, once posted the ready message of a working probe more than a second
 * after `load`.
 */
const READY_AFTER_LOAD_MS = 3000;

const escapeAttribute = (value: string) =>
  value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * Runs collectors in a sandboxed iframe (`sandbox="allow-scripts"`, opaque origin, no storage).
 * The probe module loads in CORS mode from the opaque origin, so the SDK files must be served with
 * `Access-Control-Allow-Origin`. The iframe is removed when the report arrives, on timeout, or when
 * `limit.stop` aborts. `limit.loadMs` bounds the load until the probe is ready, `limit.ms` the run
 * after it.
 */
export function runInSandboxedIframe(
  scope: object,
  scriptUrl: string,
  request: RunRequest,
  limit: Limit,
): Promise<RunReport> {
  const document = readProp(scope, 'document') as Document | undefined;
  const parent = document?.body ?? document?.documentElement;
  if (!document || !parent) return Promise.reject(new Error('no document to host the iframe'));
  const iframe = document.createElement('iframe');
  iframe.setAttribute('sandbox', 'allow-scripts');
  iframe.setAttribute('aria-hidden', 'true');
  iframe.setAttribute('title', 'nunchi probe');
  iframe.tabIndex = -1;
  iframe.style.cssText =
    'position:absolute;left:-10000px;top:0;width:1px;height:1px;border:0;opacity:0;pointer-events:none';
  iframe.srcdoc =
    '<!doctype html><html><head><meta charset="utf-8">' +
    `<script type="module" src="${escapeAttribute(scriptUrl)}"></script></head><body></body></html>`;

  let onMessage: (event: MessageEvent) => void = () => undefined;
  let onLoad: () => void = () => undefined;
  let silent: ReturnType<typeof setTimeout> | undefined;
  let isReady = false;
  let ready: () => void = () => undefined;
  // The probe says it is ready once its module (and every import) has loaded and run.
  const loaded = new Promise<void>((resolve) => {
    ready = resolve;
  });
  const answered = new Promise<RunReport>((resolve, reject) => {
    onLoad = () => {
      if (isReady) return;
      silent = setTimeout(() => {
        if (isReady) return;
        reject(
          Object.assign(
            new Error(
              `iframe probe did not say it was ready within ${READY_AFTER_LOAD_MS} ms of load`,
            ),
            { name: 'NetworkError' },
          ),
        );
      }, READY_AFTER_LOAD_MS);
    };
    onMessage = (event: MessageEvent) => {
      if (event.source !== iframe.contentWindow) return;
      const data = event.data as { type?: string } | RunResponse | null;
      if (data?.type === 'nunchi:ready') {
        isReady = true;
        ready();
        iframe.contentWindow?.postMessage(request, '*');
        return;
      }
      const response = data as RunResponse;
      if (response?.id !== request.id) return;
      if (response.type === 'nunchi:report') resolve(response.report);
      else reject(Object.assign(new Error(response.error.message), { name: response.error.name }));
    };
  });
  const finish = () => {
    clearTimeout(silent);
    (scope as Window).removeEventListener('message', onMessage);
    iframe.removeEventListener?.('load', onLoad);
    iframe.remove();
  };
  try {
    (scope as Window).addEventListener('message', onMessage);
    iframe.addEventListener?.('load', onLoad);
    parent.appendChild(iframe);
  } catch (error) {
    // The page keeps neither the listener nor the iframe.
    finish();
    return Promise.reject(error);
  }
  return timeout(answered, loaded, limit, 'iframe context', finish);
}
