import { collectors as registeredCollectors } from '../collectors/index.js';
import { BlobSink } from '../core/blobs.js';
import { readProp } from '../core/read.js';
import { failure, referencedBlobs } from '../core/runner.js';
import type { ContextRunner } from '../core/scheduler.js';
import { isTierAllowed } from '../core/tier.js';
import type {
  Collector,
  ExecContext,
  RunReport,
  SignalId,
  SignalResult,
  SkippedCollector,
  Tier,
} from '../core/types.js';
import { randomId } from '../core/uuid.js';
import { defaultIframeScriptUrl, runInSandboxedIframe } from '../iframe/host.js';
import { type Limit, timeout } from './limit.js';
import type { RunProgress, RunRequest, RunResponse } from './protocol.js';

/** Where else the page runs collectors (phase t2). Each context is closed when it answers. */
export interface ContextOptions {
  /** Run worker-capable collectors in a dedicated worker (default true). */
  readonly dedicatedWorker?: boolean;
  /** Take the context snapshot (J7) in a shared worker too (default true). */
  readonly sharedWorker?: boolean;
  /**
   * Run service-worker collectors in a probe service worker, registered under a scope that
   * controls no page and unregistered right after. Default: on when the SDK is served from the
   * page's origin (a requirement for service workers).
   */
  readonly serviceWorker?: boolean;
  /** Run iframe-capable collectors in a sandboxed iframe (default true). */
  readonly iframe?: boolean;
  /** Module URLs, for bundlers that move the entry files. */
  readonly workerUrl?: string;
  readonly serviceWorkerUrl?: string;
  readonly iframeScriptUrl?: string;
  /**
   * Time a context may collect, counted from when it has loaded and starts on the request
   * (default 3000 ms).
   */
  readonly timeoutMs?: number;
  /**
   * Time a context may take to load: to fetch and start its script (and, for the service worker,
   * to register and activate) until it starts on the request (default 10000 ms). Over a slow
   * connection the script's download alone can take seconds, and that time no longer counts
   * against `timeoutMs`. A context takes at most `loadTimeoutMs` + `timeoutMs` in all.
   */
  readonly loadTimeoutMs?: number;
}

export interface HostRunOptions extends ContextOptions {
  readonly consentTier: Tier;
  readonly grantedPermissions: readonly string[];
  readonly only?: readonly SignalId[];
  readonly collectors?: readonly Collector[];
  /** Once it aborts, the contexts are closed, whatever still runs in them. */
  readonly stop?: AbortSignal;
}

const DEFAULT_TIMEOUT_MS = 3000;
const DEFAULT_LOAD_TIMEOUT_MS = 10_000;

function defaultWorkerUrl(): string {
  return new URL('./worker.js', import.meta.url).href;
}

function defaultServiceWorkerUrl(): string {
  return new URL('./sw.js', import.meta.url).href;
}

function sameOrigin(scope: object, url: string): boolean {
  try {
    const origin = readProp(readProp(scope, 'location'), 'origin');
    return typeof origin === 'string' && new URL(url).origin === origin;
  } catch {
    return false;
  }
}

/** Collectors a context should run: declared for it, consented and planned. */
function idsFor(context: ExecContext, options: HostRunOptions): SignalId[] {
  return (options.collectors ?? registeredCollectors)
    .filter(
      (c) =>
        c.contexts.includes(context) &&
        isTierAllowed(c.tier, options.consentTier) &&
        (!options.only || options.only.includes(c.id)),
    )
    .map((c) => c.id);
}

/** A promise and the function that resolves it. */
function signal(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function fromResponse(response: RunResponse): RunReport {
  if (response.type === 'nunchi:report') return response.report;
  throw Object.assign(new Error(response.error.message), { name: response.error.name });
}

/** What has arrived from a worker: the results it posts while it collects. */
class Arrived {
  readonly #results = new Map<SignalId, SignalResult>();
  readonly #blobs = new BlobSink();
  #skipped: readonly SkippedCollector[] = [];

  add(progress: RunProgress): void {
    if (progress.type === 'nunchi:skipped') {
      this.#skipped = progress.skipped;
      return;
    }
    this.#results.set(progress.result.id, progress.result);
    this.#blobs.merge(progress.blobs);
  }

  /**
   * The results of `collectors` in their order, whatever the order they arrived in, with
   * `missing` in place of those that neither arrived nor were skipped.
   */
  report(
    collectors: readonly Collector[],
    missing: (collector: Collector) => SignalResult | null,
  ): RunReport {
    const skipped = new Set(this.#skipped.map(({ id }) => id));
    const results = collectors.flatMap((collector) => {
      if (skipped.has(collector.id)) return [];
      return this.#results.get(collector.id) ?? missing(collector) ?? [];
    });
    const blobs = this.#blobs.list(referencedBlobs(results));
    return { results, skipped: [...this.#skipped], blobs };
  }
}

/**
 * A context that fails to start or answer still leaves evidence: every collector requested
 * there that has no result yet gets a failed one with the error, so a missing context is never
 * silent.
 */
function guarded(
  ids: readonly SignalId[],
  context: ExecContext,
  options: HostRunOptions,
  run: (arrived: Arrived) => Promise<RunReport>,
): ContextRunner {
  const byId = new Map((options.collectors ?? registeredCollectors).map((c) => [c.id, c]));
  const collectors = ids.flatMap((id) => byId.get(id) ?? []);
  return async () => {
    const started = Date.now();
    const arrived = new Arrived();
    try {
      const rest = await run(arrived);
      const posted = arrived.report(collectors, () => null);
      return {
        results: [...posted.results, ...rest.results],
        skipped: rest.skipped,
        blobs: [...posted.blobs, ...rest.blobs],
      };
    } catch (error) {
      const ms = Date.now() - started;
      return arrived.report(collectors, (c) => failure(c, context, error, ms, false));
    }
  };
}

/**
 * Handles a worker's messages: results go to `arrived`, and the report or an error ends the run.
 * The first message of the run (its skipped list, posted as soon as the worker has the request)
 * says the worker has loaded.
 */
function onAnswer(
  id: string,
  arrived: Arrived,
  resolve: (report: RunReport) => void,
  reject: (error: unknown) => void,
  started: () => void,
): (event: MessageEvent) => void {
  return (event) => {
    const message = event.data as RunResponse | RunProgress | null;
    if (message?.id !== id) return;
    started();
    if (message.type === 'nunchi:result' || message.type === 'nunchi:skipped') {
      arrived.add(message);
      return;
    }
    try {
      resolve(fromResponse(message));
    } catch (error) {
      reject(error);
    }
  };
}

function request(ids: readonly SignalId[], options: HostRunOptions): RunRequest {
  return {
    type: 'nunchi:run',
    id: randomId(),
    consentTier: options.consentTier,
    grantedPermissions: [...options.grantedPermissions],
    ids: [...ids],
  };
}

function runDedicatedWorker(
  scope: object,
  url: string,
  req: RunRequest,
  limit: Limit,
  arrived: Arrived,
) {
  const WorkerCtor = readProp(scope, 'Worker') as typeof Worker | undefined;
  if (typeof WorkerCtor !== 'function') return Promise.reject(new Error('Worker is not available'));
  const worker = new WorkerCtor(url, { type: 'module', name: 'nunchi-probe' });
  const loaded = signal();
  const answered = new Promise<RunReport>((resolve, reject) => {
    worker.onmessage = onAnswer(req.id, arrived, resolve, reject, loaded.resolve);
    worker.onerror = (event: ErrorEvent) => {
      event.preventDefault();
      reject(
        Object.assign(new Error(event.message || 'worker failed to load'), { name: 'WorkerError' }),
      );
    };
    worker.postMessage(req);
  });
  return timeout(answered, loaded.promise, limit, 'dedicated worker', () => worker.terminate());
}

function runSharedWorker(
  scope: object,
  url: string,
  req: RunRequest,
  limit: Limit,
  arrived: Arrived,
) {
  const SharedCtor = readProp(scope, 'SharedWorker') as typeof SharedWorker | undefined;
  if (typeof SharedCtor !== 'function') {
    return Promise.reject(new Error('SharedWorker is not available'));
  }
  const shared = new SharedCtor(url, { type: 'module', name: 'nunchi-probe' });
  const loaded = signal();
  const answered = new Promise<RunReport>((resolve, reject) => {
    shared.port.onmessage = onAnswer(req.id, arrived, resolve, reject, loaded.resolve);
    shared.onerror = (event: Event) => {
      event.preventDefault();
      reject(Object.assign(new Error('shared worker failed to load'), { name: 'WorkerError' }));
    };
    shared.port.start();
    shared.port.postMessage(req);
  });
  return timeout(answered, loaded.promise, limit, 'shared worker', () => shared.port.close());
}

async function runServiceWorker(scope: object, url: string, req: RunRequest, limit: Limit) {
  const container = readProp(readProp(scope, 'navigator'), 'serviceWorker') as
    | ServiceWorkerContainer
    | undefined;
  if (!container || typeof container.register !== 'function') {
    throw new Error('service workers are not available');
  }
  // A scope below the script that no page lives in: the probe never controls a page.
  const probeScope = new URL('./nunchi-probe/', url).href;
  const registered = container.register(url, { scope: probeScope, type: 'module' });
  let ended = false;
  const loaded = signal();
  const run = (async () => {
    const worker = await activeWorker(await registered);
    // Registered and activated: what is left is the collection.
    loaded.resolve();
    // register() and activation can outlast the deadline. The cleanup has then already queued
    // the unregistration, and a probe that collects for a run nobody waits for is a side effect.
    if (ended) throw new Error('service worker started after the deadline');
    const channel = new MessageChannel();
    const answered = new Promise<RunReport>((resolve, reject) => {
      channel.port1.onmessage = (event: MessageEvent) => {
        const response = event.data as RunResponse;
        if (response?.id !== req.id) return;
        try {
          resolve(fromResponse(response));
        } catch (error) {
          reject(error);
        }
      };
    });
    worker.postMessage(req, [channel.port2]);
    try {
      return await answered;
    } finally {
      channel.port1.close();
    }
  })();
  return timeout(run, loaded.promise, limit, 'service worker', () => {
    ended = true;
    // Chained to register() itself, not to its result: a registration that resolves after the
    // deadline is removed as soon as it exists instead of staying in the visitor's profile.
    void registered.then((registration) => registration.unregister()).catch(() => undefined);
  });
}

function activeWorker(registration: ServiceWorkerRegistration): Promise<ServiceWorker> {
  if (registration.active) return Promise.resolve(registration.active);
  const pending = registration.installing ?? registration.waiting;
  if (!pending) return Promise.reject(new Error('service worker did not install'));
  return new Promise((resolve, reject) => {
    pending.addEventListener('statechange', () => {
      if (pending.state === 'activated') resolve(pending);
      else if (pending.state === 'redundant') reject(new Error('service worker became redundant'));
    });
  });
}

/**
 * Builds the phase-t2 runners: a dedicated worker for worker-capable collectors, a shared worker
 * for the context snapshot, the probe service worker and the sandboxed iframe.
 */
export function createContextRunners(scope: object, options: HostRunOptions): ContextRunner[] {
  const runners: ContextRunner[] = [];
  const limit: Limit = {
    loadMs: options.loadTimeoutMs ?? DEFAULT_LOAD_TIMEOUT_MS,
    ms: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    stop: options.stop,
  };

  const workerIds = idsFor('worker', options);
  const workerUrl = options.workerUrl ?? defaultWorkerUrl();
  if (options.dedicatedWorker !== false && workerIds.length > 0) {
    runners.push(
      guarded(workerIds, 'worker', options, (arrived) =>
        runDedicatedWorker(scope, workerUrl, request(workerIds, options), limit, arrived),
      ),
    );
  }
  const sharedIds = idsFor('sharedworker', options);
  if (options.sharedWorker !== false && sharedIds.length > 0) {
    runners.push(
      guarded(sharedIds, 'sharedworker', options, (arrived) =>
        runSharedWorker(scope, workerUrl, request(sharedIds, options), limit, arrived),
      ),
    );
  }
  const swIds = idsFor('serviceworker', options);
  const swUrl = options.serviceWorkerUrl ?? defaultServiceWorkerUrl();
  const swEnabled = options.serviceWorker ?? sameOrigin(scope, swUrl);
  if (swEnabled && swIds.length > 0) {
    runners.push(
      guarded(swIds, 'serviceworker', options, () =>
        runServiceWorker(scope, swUrl, request(swIds, options), limit),
      ),
    );
  }
  const iframeIds = idsFor('iframe', options);
  if (options.iframe !== false && iframeIds.length > 0) {
    const iframeUrl = options.iframeScriptUrl ?? defaultIframeScriptUrl();
    runners.push(
      guarded(iframeIds, 'iframe', options, () =>
        runInSandboxedIframe(scope, iframeUrl, request(iframeIds, options), limit),
      ),
    );
  }
  return runners;
}
