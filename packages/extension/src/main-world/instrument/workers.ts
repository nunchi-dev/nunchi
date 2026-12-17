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
import { indexIn, lowerOf, SafeSet, SafeWeakSet, sliceOf } from '../safe.ts';

/** Different scripts (or names) remembered to tell a repeated start from a new one. */
const MAX_REMEMBERED = 1000;

/**
 * True the first time `key` is seen. Past `MAX_REMEMBERED` keys every start counts, so that a page
 * cannot hide new ones behind many old ones.
 */
function firstTime(seen: SafeSet<string>, key: string): boolean {
  if (seen.has(key)) return false;
  if (seen.size < MAX_REMEMBERED) seen.add(key);
  return true;
}

export function instrumentWorkers(win: Win, rec: Recorder): void {
  const urlHref = getterOf(protoOf(win, 'URL'), 'href');
  const baseUri = getterOf(protoOf(win, 'Node'), 'baseURI');
  const document = win.document;
  // A page that starts the same shared worker, registers the same service worker script again or
  // adds another module to a worklet starts nothing new; those count once.
  const shared = new SafeSet<string>();
  const services = new SafeSet<string>();
  const worklets = new SafeWeakSet<object>();

  /** Kind, scheme and URL of a start, read without running page code. */
  const describe = (type: WorkerStartData['type'], rawUrl: unknown, options: unknown) => {
    const data: WorkerStartData = bare({ type, scheme: 'other' as WorkerStartData['scheme'] });
    let text: unknown;
    try {
      // A string or a URL object, read through the original getter; anything else (a trusted
      // script URL) is not converted here, since that would run page code.
      text = typeof rawUrl === 'string' ? rawUrl : urlHref(rawUrl);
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
    } catch {
      // The start counts even when where it came from cannot be read.
    }
    return { data, text: typeof text === 'string' ? text : undefined };
  };

  const note = (api: string, data: WorkerStartData) => {
    rec.record('worker.start', api, { ...data });
  };

  hookConstructor(win, 'Worker', (_worker, args) => {
    note('Worker', describe('dedicated', arg(args, 0), arg(args, 1)).data);
  });
  hookConstructor(win, 'SharedWorker', (_worker, args) => {
    const options = arg(args, 1);
    const { data, text } = describe('shared', arg(args, 0), options);
    // The same script and name connect to the worker already running.
    let name: unknown = options;
    if (typeof options === 'object' && options !== null) {
      name = P.getOwnPropertyDescriptor(options, 'name')?.value;
    }
    const script = data.url ?? text;
    // A script given as something other than a string or URL is not read, so it counts each time.
    const key = `${script} ${typeof name === 'string' ? name : ''}`;
    if (script === undefined || firstTime(shared, key)) note('SharedWorker', data);
  });
  hookMethod(protoOf(win, 'ServiceWorkerContainer'), 'register', (_self, args, _result, threw) => {
    if (threw) return;
    const { data, text } = describe('service', arg(args, 0), arg(args, 1));
    // A registration of a script the page registered before is the same service worker, and so is
    // one the browser turns down.
    const script = data.url ?? text;
    if (script === undefined || firstTime(services, script)) {
      note('ServiceWorkerContainer.register', data);
    }
  });
  hookMethod(protoOf(win, 'Worklet'), 'addModule', (self, args, _result, threw) => {
    if (threw || typeof self !== 'object' || self === null || worklets.has(self)) return;
    worklets.add(self);
    note('Worklet.addModule', describe('worklet', arg(args, 0), undefined).data);
  });
}

/**
 * Where a worker's script comes from: its scheme, and its URL without the fragment when it has
 * one of its own (http or https). A `blob:` or `data:` script has no address worth keeping. Parsed
 * with the original `URL`, which a page may have replaced since.
 */
export function locate(
  text: string,
  base: string,
): { scheme: WorkerStartData['scheme']; url?: string } | undefined {
  const { URL: Url, urlHref, urlProtocol } = P;
  if (!Url || !urlHref || !urlProtocol) return undefined;
  try {
    const parsed = P.construct(Url, [text, base]);
    const protocol = P.apply(urlProtocol, parsed, []);
    const href = P.apply(urlHref, parsed, []);
    if (typeof protocol !== 'string' || typeof href !== 'string') return undefined;
    const scheme = lowerOf(sliceOf(protocol, 0, -1));
    if (scheme === 'http' || scheme === 'https') {
      const hash = indexIn(href, '#');
      return { scheme, url: sliceOf(hash < 0 ? href : sliceOf(href, 0, hash), 0, 2048) };
    }
    return { scheme: scheme === 'blob' || scheme === 'data' ? scheme : 'other' };
  } catch {
    return undefined;
  }
}
