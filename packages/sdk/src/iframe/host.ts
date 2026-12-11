import { readProp } from '../core/read.js';
import { whenStopped } from '../core/stop.js';
import { timeLimit } from '../core/time-limit.js';
import type { RunReport } from '../core/types.js';
import type { RunRequest, RunResponse } from '../workers/protocol.js';

/** URL of the iframe probe module, next to this file in the published package. */
export function defaultIframeScriptUrl(): string {
  return new URL('./probe.js', import.meta.url).href;
}

const escapeAttribute = (value: string) =>
  value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * Runs collectors in a sandboxed iframe (`sandbox="allow-scripts"`, opaque origin, no storage).
 * The probe module loads in CORS mode from the opaque origin, so the SDK files must be served with
 * `Access-Control-Allow-Origin`. The iframe is removed when the report arrives, on timeout, or when
 * `stop` aborts.
 */
export function runInSandboxedIframe(
  scope: object,
  scriptUrl: string,
  request: RunRequest,
  timeoutMs: number,
  stop?: AbortSignal,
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

  return new Promise<RunReport>((resolve, reject) => {
    let inTime: () => void = () => undefined;
    const finish = () => {
      inTime();
      scope && (scope as Window).removeEventListener('message', onMessage);
      iframe.remove();
    };
    const onMessage = (event: MessageEvent) => {
      if (event.source !== iframe.contentWindow) return;
      const data = event.data as { type?: string } | RunResponse | null;
      if (data?.type === 'nunchi:ready') {
        iframe.contentWindow?.postMessage(request, '*');
        return;
      }
      const response = data as RunResponse;
      if (response?.id !== request.id) return;
      finish();
      if (response.type === 'nunchi:report') resolve(response.report);
      else reject(Object.assign(new Error(response.error.message), { name: response.error.name }));
    };
    try {
      (scope as Window).addEventListener('message', onMessage);
      inTime = timeLimit(timeoutMs, () => {
        finish();
        reject(
          Object.assign(new Error(`iframe context exceeded ${timeoutMs} ms`), {
            name: 'TimeoutError',
          }),
        );
      });
      parent.appendChild(iframe);
      whenStopped(stop, () => {
        finish();
        reject(stop?.reason);
      });
    } catch (error) {
      // The page keeps neither the listener nor the iframe.
      finish();
      reject(error);
    }
  });
}
