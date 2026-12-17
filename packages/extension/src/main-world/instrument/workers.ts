/**
 * Code the page starts outside its documents: dedicated and shared workers, service worker
 * registrations and worklet modules. The observer cannot run in them (a content script does not
 * reach a worker, and putting code into one would change what the page runs), so it records
 * that they were started, by which script, and from where.
 */

import type { WorkerStartData } from '../../core/events.ts';
import { arg, bare, getterOf, hookConstructor, hookMethod, protoOf, type Win } from '../hooks.ts';
import { P } from '../pristine.ts';
import type { Recorder } from '../recorder.ts';
import { lowerOf, sliceOf } from '../safe.ts';

export function instrumentWorkers(win: Win, rec: Recorder): void {
  const urlHref = getterOf(protoOf(win, 'URL'), 'href');
  const baseUri = getterOf(protoOf(win, 'Node'), 'baseURI');
  const document = win.document;

  const note = (api: string, type: WorkerStartData['type'], rawUrl: unknown, options: unknown) => {
    const data: WorkerStartData = bare({ type, scheme: 'other' as WorkerStartData['scheme'] });
    // A string or a URL object, read through the original getter; anything else (a trusted
    // script URL) is not converted here, since that would run page code.
    const text = typeof rawUrl === 'string' ? rawUrl : urlHref(rawUrl);
    if (typeof text === 'string') {
      const base = document ? baseUri(document) : undefined;
      const where = locate(text, typeof base === 'string' ? base : `${win.location.href}`);
      if (where) {
        data.scheme = where.scheme;
        if (where.url !== undefined) data.url = where.url;
      }
    }
    if (typeof options === 'object' && options !== null) {
      // Own data properties only: a getter on the page's options object is not run.
      const descriptor = P.getOwnPropertyDescriptor(options, 'type');
      if (descriptor && descriptor.value === 'module') data.module = true;
    }
    rec.record('worker.start', api, { ...data });
  };

  hookConstructor(win, 'Worker', (_worker, args) => {
    note('Worker', 'dedicated', arg(args, 0), arg(args, 1));
  });
  hookConstructor(win, 'SharedWorker', (_worker, args) => {
    note('SharedWorker', 'shared', arg(args, 0), arg(args, 1));
  });
  hookMethod(protoOf(win, 'ServiceWorkerContainer'), 'register', (_self, args, _result, threw) => {
    if (!threw) note('ServiceWorkerContainer.register', 'service', arg(args, 0), arg(args, 1));
  });
  hookMethod(protoOf(win, 'Worklet'), 'addModule', (_self, args, _result, threw) => {
    if (!threw) note('Worklet.addModule', 'worklet', arg(args, 0), undefined);
  });
}

/**
 * Where a worker's script comes from: its scheme, and its URL without the fragment when it has
 * one of its own (http or https). A `blob:` or `data:` script has no address worth keeping.
 */
export function locate(
  text: string,
  base: string,
): { scheme: WorkerStartData['scheme']; url?: string } | undefined {
  let parsed: URL;
  try {
    parsed = new URL(text, base);
  } catch {
    return undefined;
  }
  const scheme = lowerOf(sliceOf(parsed.protocol, 0, -1));
  if (scheme === 'http' || scheme === 'https') {
    parsed.hash = '';
    return { scheme, url: sliceOf(parsed.href, 0, 2048) };
  }
  return { scheme: scheme === 'blob' || scheme === 'data' ? scheme : 'other' };
}
