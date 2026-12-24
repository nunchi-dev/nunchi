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
import { indexIn, lowerOf, SafeSet, SafeWeakMap, SafeWeakSet, sliceOf } from '../safe.ts';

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

/** What a page started already, kept per page so that its same-origin frames share it. */
interface Started {
  shared: SafeSet<string>;
  services: SafeSet<string>;
  worklets: SafeWeakSet<object>;
}

const startedByPage = new SafeWeakMap<Recorder, Started>();

function startedOf(rec: Recorder): Started {
  let started = startedByPage.get(rec);
  if (!started) {
    started = { shared: new SafeSet(), services: new SafeSet(), worklets: new SafeWeakSet() };
    startedByPage.set(rec, started);
  }
  return started;
}

/** A primitive as the browser turns it into a string, or undefined when that could run code. */
function primitiveText(value: unknown): string | undefined {
  if (value === undefined) return '';
  if (value === null) return 'null';
  const type = typeof value;
  if (type === 'string') return value as string;
  if (type === 'number' || type === 'boolean' || type === 'bigint') return `${value as number}`;
  return undefined;
}

/**
 * The value of an options dictionary member as the browser reads it, without running the page's
 * getters: a data property of the object or of its prototypes (`{ value: undefined }` when there
 * is none). A page's proxy still sees the lookups (its traps run), as when `type` is read.
 * Undefined when the value cannot be read that way: a getter, or a proxy that throws.
 */
function optionOf(options: unknown, key: string): { value: unknown } | undefined {
  if (options === undefined || options === null) return { value: undefined };
  if (typeof options !== 'object' && typeof options !== 'function') return undefined;
  try {
    let holder: object | null = options;
    for (let depth = 0; holder !== null && depth < 32; depth++) {
      const descriptor = P.getOwnPropertyDescriptor(holder, key);
      if (descriptor)
        return P.hasOwn(descriptor, 'value') ? { value: descriptor.value } : undefined;
      holder = P.getPrototypeOf(holder);
    }
    return holder === null ? { value: undefined } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The name a shared worker is started with, read without running page code: the options as a
 * string, or the `name` member of the options object. Undefined when it cannot be read that way
 * (a getter, an object, a page's proxy that throws), and such a start counts each time.
 */
export function sharedWorkerName(options: unknown): string | undefined {
  if (typeof options !== 'object' && typeof options !== 'function') {
    return primitiveText(options);
  }
  const name = optionOf(options, 'name');
  return name === undefined ? undefined : primitiveText(name.value);
}

/**
 * The scope a service worker is registered for, as the browser resolves it: a scope the options
 * name against the document's base URL (`base`, the one the script was resolved against), and
 * without one the script's folder. Undefined when it cannot be read without running a getter.
 */
export function serviceWorkerScope(
  options: unknown,
  script: string,
  base: string,
): string | undefined {
  const scope = optionOf(options, 'scope');
  if (scope === undefined) return undefined;
  if (scope.value === undefined) return locate('./', script)?.url;
  const text = primitiveText(scope.value);
  return text === undefined ? undefined : locate(text, base)?.url;
}

/** Characters of a shared worker's name kept in its event. */
const NAME_LIMIT = 200;

export function instrumentWorkers(win: Win, rec: Recorder): void {
  const urlHref = getterOf(protoOf(win, 'URL'), 'href');
  const baseUri = getterOf(protoOf(win, 'Node'), 'baseURI');
  const document = win.document;
  // A page that starts the same shared worker, registers the same service worker for the same
  // scope again or adds another module to a worklet starts nothing new; those count once, in any
  // of the page's frames.
  const { shared, services, worklets } = startedOf(rec);

  /** Kind, scheme and URL of a start, read without running page code. */
  const describe = (type: WorkerStartData['type'], rawUrl: unknown, options: unknown) => {
    const data: WorkerStartData = bare({ type, scheme: 'other' as WorkerStartData['scheme'] });
    let text: unknown;
    let scope: string | undefined;
    try {
      // A string or a URL object, read through the original getter; anything else (a trusted
      // script URL) is not converted here, since that would run page code.
      text = typeof rawUrl === 'string' ? rawUrl : urlHref(rawUrl);
      const documentBase = document ? baseUri(document) : undefined;
      const base = typeof documentBase === 'string' ? documentBase : `${win.location.href}`;
      if (typeof text === 'string') {
        const where = locate(text, base);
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
      if (type === 'service' && data.url !== undefined) {
        scope = serviceWorkerScope(options, data.url, base);
      }
    } catch {
      // The start counts even when where it came from cannot be read.
    }
    return { data, text: typeof text === 'string' ? text : undefined, scope };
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
    // The same script and name connect to the worker already running. A script or a name that is
    // not read here counts each time.
    const name = sharedWorkerName(options);
    if (name !== undefined && name.length > NAME_LIMIT) {
      // Cut with the original slice; the count does not merge starts by a cut name.
      data.name = sliceOf(name, 0, NAME_LIMIT);
      data.nameCut = true;
    } else if (name !== undefined) {
      data.name = name;
    }
    const script = data.url ?? text;
    if (script === undefined || name === undefined || firstTime(shared, `${script} ${name}`)) {
      note('SharedWorker', data);
    }
  });
  hookMethod(protoOf(win, 'ServiceWorkerContainer'), 'register', (_self, args, _result, threw) => {
    if (threw) return;
    const { data, text, scope } = describe('service', arg(args, 0), arg(args, 1));
    // The same script registered again for the same scope is the same service worker. One whose
    // scope is not read counts each time.
    if (scope !== undefined) data.scope = scope;
    const script = data.url ?? text;
    if (script === undefined || scope === undefined || firstTime(services, `${script} ${scope}`)) {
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
