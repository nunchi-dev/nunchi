import { collectors as registeredCollectors } from '../collectors/index.js';
import { readProp } from '../core/read.js';
import { failure } from '../core/runner.js';
import type { ContextRunner } from '../core/scheduler.js';
import { isTierAllowed } from '../core/tier.js';
import type { Collector, ExecContext, RunReport, SignalId, Tier } from '../core/types.js';
import { randomId } from '../core/uuid.js';
import { defaultIframeScriptUrl, runInSandboxedIframe } from '../iframe/host.js';
import type { RunRequest, RunResponse } from './protocol.js';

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
  /** Time limit per context (default 3000 ms). */
  readonly timeoutMs?: number;
}

export interface HostRunOptions extends ContextOptions {
  readonly consentTier: Tier;
  readonly grantedPermissions: readonly string[];
  readonly only?: readonly SignalId[];
  readonly collectors?: readonly Collector[];
}

const CONTEXT_SNAPSHOT: SignalId = 'engine.context-consistency';
const DEFAULT_TIMEOUT_MS = 3000;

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

function timeout<T>(
  promise: Promise<T>,
  ms: number,
  what: string,
  cleanup: () => void,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(Object.assign(new Error(`${what} exceeded ${ms} ms`), { name: 'TimeoutError' }));
    }, ms);
  });
  return Promise.race([promise, limit]).finally(() => {
    clearTimeout(timer);
    cleanup();
  });
}

function fromResponse(response: RunResponse): RunReport {
  if (response.type === 'nunchi:report') return response.report;
  throw Object.assign(new Error(response.error.message), { name: response.error.name });
}

/**
 * A context that fails to start or answer still leaves evidence: every collector requested
 * there gets a failed result with the error, so a missing context is never silent.
 */
function failedReport(
  ids: readonly SignalId[],
  context: ExecContext,
  error: unknown,
  ms: number,
  options: HostRunOptions,
): RunReport {
  const byId = new Map((options.collectors ?? registeredCollectors).map((c) => [c.id, c]));
  const results = ids.flatMap((id) => {
    const collector = byId.get(id);
    return collector ? [failure(collector, context, error, ms, false)] : [];
  });
  return { results, skipped: [], blobs: [] };
}

function guarded(
  ids: readonly SignalId[],
  context: ExecContext,
  options: HostRunOptions,
  run: () => Promise<RunReport>,
): ContextRunner {
  return async () => {
    const started = Date.now();
    try {
      return await run();
    } catch (error) {
      return failedReport(ids, context, error, Date.now() - started, options);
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

function runDedicatedWorker(scope: object, url: string, req: RunRequest, ms: number) {
  const WorkerCtor = readProp(scope, 'Worker') as typeof Worker | undefined;
  if (typeof WorkerCtor !== 'function') return Promise.reject(new Error('Worker is not available'));
  const worker = new WorkerCtor(url, { type: 'module', name: 'nunchi-probe' });
  const answered = new Promise<RunReport>((resolve, reject) => {
    worker.onmessage = (event: MessageEvent) => {
      const response = event.data as RunResponse;
      if (response?.id !== req.id) return;
      try {
        resolve(fromResponse(response));
      } catch (error) {
        reject(error);
      }
    };
    worker.onerror = (event: ErrorEvent) => {
      event.preventDefault();
      reject(
        Object.assign(new Error(event.message || 'worker failed to load'), { name: 'WorkerError' }),
      );
    };
    worker.postMessage(req);
  });
  return timeout(answered, ms, 'dedicated worker', () => worker.terminate());
}

function runSharedWorker(scope: object, url: string, req: RunRequest, ms: number) {
  const SharedCtor = readProp(scope, 'SharedWorker') as typeof SharedWorker | undefined;
  if (typeof SharedCtor !== 'function') {
    return Promise.reject(new Error('SharedWorker is not available'));
  }
  const shared = new SharedCtor(url, { type: 'module', name: 'nunchi-probe' });
  const answered = new Promise<RunReport>((resolve, reject) => {
    shared.port.onmessage = (event: MessageEvent) => {
      const response = event.data as RunResponse;
      if (response?.id !== req.id) return;
      try {
        resolve(fromResponse(response));
      } catch (error) {
        reject(error);
      }
    };
    shared.onerror = (event: Event) => {
      event.preventDefault();
      reject(Object.assign(new Error('shared worker failed to load'), { name: 'WorkerError' }));
    };
    shared.port.start();
    shared.port.postMessage(req);
  });
  return timeout(answered, ms, 'shared worker', () => shared.port.close());
}

async function runServiceWorker(scope: object, url: string, req: RunRequest, ms: number) {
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
  const run = (async () => {
    const worker = await activeWorker(await registered);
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
  return timeout(run, ms, 'service worker', () => {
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
  const ms = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const workerIds = idsFor('worker', options);
  const workerUrl = options.workerUrl ?? defaultWorkerUrl();
  if (options.dedicatedWorker !== false && workerIds.length > 0) {
    runners.push(
      guarded(workerIds, 'worker', options, () =>
        runDedicatedWorker(scope, workerUrl, request(workerIds, options), ms),
      ),
    );
  }
  const sharedIds = workerIds.filter((id) => id === CONTEXT_SNAPSHOT);
  if (options.sharedWorker !== false && sharedIds.length > 0) {
    runners.push(
      guarded(sharedIds, 'worker', options, () =>
        runSharedWorker(scope, workerUrl, request(sharedIds, options), ms),
      ),
    );
  }
  const swIds = idsFor('serviceworker', options);
  const swUrl = options.serviceWorkerUrl ?? defaultServiceWorkerUrl();
  const swEnabled = options.serviceWorker ?? sameOrigin(scope, swUrl);
  if (swEnabled && swIds.length > 0) {
    runners.push(
      guarded(swIds, 'serviceworker', options, () =>
        runServiceWorker(scope, swUrl, request(swIds, options), ms),
      ),
    );
  }
  const iframeIds = idsFor('iframe', options);
  if (options.iframe !== false && iframeIds.length > 0) {
    const iframeUrl = options.iframeScriptUrl ?? defaultIframeScriptUrl();
    runners.push(
      guarded(iframeIds, 'iframe', options, () =>
        runInSandboxedIframe(scope, iframeUrl, request(iframeIds, options), ms),
      ),
    );
  }
  return runners;
}
