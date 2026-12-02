import { collectors as registeredCollectors } from '../collectors/index.js';
import { REGISTRY_VERSION } from '../generated/signals.js';
import { type ContextOptions, createContextRunners } from '../workers/host.js';
import { envDigest, readEnvSummary } from './env-summary.js';
import { currentEnvironment } from './environment.js';
import { toSignalError } from './errors.js';
import type {
  Build,
  CollectionPlan,
  CollectPayload,
  EnvSummary,
  PayloadMode,
  PlanMode,
} from './payload.js';
import { PendingStore } from './pending.js';
import { defaultFetch, type FetchLike, PLAN_TIMEOUT_MS, requestPlan } from './plan.js';
import { readProp } from './read.js';
import { PHASE_BUDGET_MS, phaseOf, runSchedule, type ScheduleReport } from './scheduler.js';
import { DEFAULT_LOCK_TTL_MS, singleFlight } from './single-flight.js';
import { isTierAllowed } from './tier.js';
import { type Ack, endpointUrl, PayloadSender, toPayloadBlobs } from './transport.js';
import type { Collector, SignalError, SignalId, Tier } from './types.js';
import { SDK_BUILD } from './version.js';

export interface NunchiOptions {
  /** Base URL of the ingest API: the SDK posts to `<endpoint>/plan` and `<endpoint>/collect`. */
  readonly endpoint: string;
  /** Session id issued by the server (rendered into the page; the cookie may be HttpOnly). */
  readonly sid: string;
  /** Per-page nonce issued by the server. */
  readonly nonce: string;
  /** Highest consented tier (default T1). T2 runs after interaction, T4 is research mode. */
  readonly consentTier?: Tier;
  /** Permissions the visitor granted in the consent UI (T3 collectors need theirs). */
  readonly grantedPermissions?: readonly string[];
  /** Collectors to consider (default: every registered collector). */
  readonly collectors?: readonly Collector[];
  /** Worker, service-worker and iframe contexts (phase t2); `false` disables them. */
  readonly contexts?: ContextOptions | false;
  /** Interaction phase (T2 signals in a follow-up payload); `false` disables it. */
  readonly interaction?: { readonly windowMs?: number } | false;
  /** Called with the outcome of the interaction-phase payload. */
  readonly onInteraction?: (outcome: CollectOutcome) => void;
  readonly planTimeoutMs?: number;
  readonly build?: Build;
  /** Global scope (default globalThis); injectable for tests. */
  readonly scope?: object;
  readonly fetch?: FetchLike;
}

export interface CollectOutcome {
  /**
   * sent: acknowledged by ingest. unacknowledged: retries ran out; the payload stays pending and
   * a beacon goes out on pagehide. skipped: plan `none`. follower: another tab collected.
   * failed: an unexpected error.
   */
  readonly status: 'sent' | 'unacknowledged' | 'skipped' | 'follower' | 'failed';
  readonly mode: PlanMode;
  readonly payloadId: string | null;
  readonly planId: string | null;
  readonly envDigest: string | null;
  readonly report: ScheduleReport | null;
  readonly ack: Ack | null;
  readonly error: SignalError | null;
}

const inflight = new Map<string, Promise<CollectOutcome>>();

/**
 * Collects once per page and session: repeated calls on the same page share the in-flight run
 * (dedup layer 2), other tabs wait for the tab holding the lock, and the collection plan (layer
 * 1) decides which signals are due.
 */
export function collect(options: NunchiOptions): Promise<CollectOutcome> {
  const existing = inflight.get(options.sid);
  if (existing) return existing;
  const run = runCollection(options).finally(() => inflight.delete(options.sid));
  inflight.set(options.sid, run);
  return run;
}

function outcome(
  partial: Partial<CollectOutcome> & Pick<CollectOutcome, 'status'>,
): CollectOutcome {
  return {
    mode: 'none',
    payloadId: null,
    planId: null,
    envDigest: null,
    report: null,
    ack: null,
    error: null,
    ...partial,
  };
}

async function runCollection(options: NunchiOptions): Promise<CollectOutcome> {
  try {
    const scope = options.scope ?? globalThis;
    const summary = readEnvSummary(scope);
    const digest = await envDigest(summary);
    const flight = await singleFlight(
      options.sid,
      async (lease) => {
        const value = await ownerRun(options, scope, summary, digest, (ms) => lease.setTtl(ms));
        const ok = value.status === 'sent' || value.status === 'skipped';
        return {
          value,
          completion: { payloadId: value.payloadId, mode: value.mode, at: Date.now(), ok },
        };
      },
      { scope, ttlMs: DEFAULT_LOCK_TTL_MS },
    );
    if (flight.role === 'owner') return flight.value;
    return outcome({
      status: 'follower',
      mode: (flight.completion?.mode as PlanMode | undefined) ?? 'none',
      payloadId: flight.completion?.payloadId ?? null,
      envDigest: digest,
    });
  } catch (error) {
    return outcome({ status: 'failed', error: toSignalError(error) });
  }
}

function lastPlanKey(sid: string): string {
  return `nunchi:plan:${sid}`;
}

function sessionValue(scope: object, key: string, value?: string): string | null {
  try {
    const storage = readProp(scope, 'sessionStorage') as Storage | undefined;
    if (!storage) return null;
    if (value !== undefined) storage.setItem(key, value);
    return storage.getItem(key);
  } catch {
    return null;
  }
}

function pageInfo(scope: object): CollectPayload['page'] {
  const location = readProp(scope, 'location');
  const origin = readProp(location, 'origin');
  const path = readProp(location, 'pathname');
  return typeof origin === 'string' && typeof path === 'string' ? { origin, path } : undefined;
}

async function ownerRun(
  options: NunchiOptions,
  scope: object,
  summary: EnvSummary,
  digest: string,
  setLockTtl: (ms: number) => void,
): Promise<CollectOutcome> {
  const startedAt = new Date().toISOString();
  const fetchFn = options.fetch ?? defaultFetch(scope);
  const consentTier = options.consentTier ?? 'T1';
  const build = options.build ?? SDK_BUILD;
  const lastPlanId = sessionValue(scope, lastPlanKey(options.sid));
  const plan = await requestPlan({
    url: endpointUrl(options.endpoint, 'plan', scope),
    fetch: fetchFn,
    timeoutMs: options.planTimeoutMs ?? PLAN_TIMEOUT_MS,
    request: {
      planRequestVersion: 1,
      sid: options.sid,
      nonce: options.nonce,
      sdk: build,
      registryVersion: REGISTRY_VERSION,
      consentLevel: consentTier,
      envDigest: digest,
      env: summary,
      ...(lastPlanId ? { lastPlanId } : {}),
    },
  });
  if (plan) {
    sessionValue(scope, lastPlanKey(options.sid), plan.planId);
    if (plan.lockTtlMs !== undefined) setLockTtl(plan.lockTtlMs);
  }
  if (plan?.mode === 'none') {
    return outcome({ status: 'skipped', mode: 'none', planId: plan.planId, envDigest: digest });
  }
  const mode: PayloadMode = plan ? (plan.mode as PayloadMode) : 'full';
  const collectors = options.collectors ?? registeredCollectors;
  const env = currentEnvironment(scope);
  const only = plan ? plan.collect : undefined;
  const grantedPermissions = options.grantedPermissions ?? [];

  // Interaction-phase collectors start observing now, so they see what happens before the
  // first interaction (T2 is allowed only when consented).
  const interactive =
    options.interaction !== false && isTierAllowed('T2', consentTier) && mode !== 'heartbeat';
  if (interactive) {
    for (const collector of collectors) {
      if (phaseOf(collector) !== 't4') continue;
      if (only && !only.includes(collector.id)) continue;
      try {
        collector.observe?.(env);
      } catch {
        // Observation is best effort.
      }
    }
  }

  const report =
    mode === 'heartbeat'
      ? null
      : await runSchedule(collectors, {
          env,
          context: 'window',
          consentTier,
          grantedPermissions,
          ...(only ? { only } : {}),
          contextRunners:
            options.contexts === false
              ? []
              : createContextRunners(scope, {
                  ...(options.contexts ?? {}),
                  consentTier,
                  grantedPermissions,
                  ...(only ? { only } : {}),
                  // Contexts run only the caller's collectors, not every registered one.
                  ...(options.collectors ? { collectors: options.collectors } : {}),
                }),
        });

  const page = pageInfo(scope);
  const base = {
    payloadVersion: 1 as const,
    sid: options.sid,
    nonce: options.nonce,
    mode,
    envDigest: digest,
    sdk: build,
    registryVersion: REGISTRY_VERSION,
    consentLevel: consentTier,
    ...(grantedPermissions.length > 0 ? { grantedPermissions } : {}),
    ...(plan ? { planId: plan.planId } : {}),
    startedAt,
    finishedAt: new Date().toISOString(),
    ...(page ? { page } : {}),
  };
  const sent = await sendPayload(options, scope, fetchFn, 'main', {
    ...base,
    signals: report?.results ?? [],
    ...(report ? { skipped: report.skipped.filter((s) => s.reason !== 'plan') } : {}),
    ...(report && report.blobs.length > 0 ? { blobs: toPayloadBlobs(report.blobs) } : {}),
  });

  if (interactive && report && report.deferred.length > 0) {
    armInteraction(options, scope, report.deferred, {
      plan,
      digest,
      base,
      nonce: sent.ack?.nonce ?? options.nonce,
      fetchFn,
    });
  }
  return outcome({
    status: sent.ack?.ok ? 'sent' : 'unacknowledged',
    mode,
    payloadId: sent.payloadId,
    planId: plan?.planId ?? null,
    envDigest: digest,
    report,
    ack: sent.ack,
  });
}

async function sendPayload(
  options: NunchiOptions,
  scope: object,
  fetchFn: FetchLike | undefined,
  kind: string,
  payload: Omit<CollectPayload, 'payloadId' | 'attempt'>,
): Promise<{ payloadId: string; ack: Ack | null }> {
  const pending = new PendingStore(scope, options.sid, kind);
  const { payloadId } = pending.begin();
  const sender = new PayloadSender({
    scope,
    endpoint: options.endpoint,
    fetch: fetchFn,
    pending,
    payload: { ...payload, payloadId },
  });
  const ack = await sender.send();
  return { payloadId, ack };
}

const INTERACTION_EVENTS = ['pointerdown', 'keydown', 'touchend'] as const;
const DEFAULT_INTERACTION_WINDOW_MS = 5000;

/**
 * T2 signals run only after the visitor interacts with the page (plan §1.3). After the first
 * trusted interaction and an observation window, they are collected and sent as a follow-up
 * payload (`delta`, same plan and envDigest, new payloadId).
 */
function armInteraction(
  options: NunchiOptions,
  scope: object,
  deferred: readonly Collector[],
  context: {
    plan: CollectionPlan | null;
    digest: string;
    base: Omit<CollectPayload, 'payloadId' | 'signals'>;
    nonce: string;
    fetchFn: FetchLike | undefined;
  },
): void {
  const add = readProp(scope, 'addEventListener') as typeof addEventListener | undefined;
  const remove = readProp(scope, 'removeEventListener') as typeof removeEventListener | undefined;
  if (typeof add !== 'function' || typeof remove !== 'function') return;
  const windowMs =
    (options.interaction ? options.interaction.windowMs : undefined) ??
    DEFAULT_INTERACTION_WINDOW_MS;
  const document = readProp(scope, 'document') as Document | undefined;
  let started = false;
  let ran = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  // The window ends early when the page is hidden (tab switch, navigation): the visitor may not
  // come back, and the pagehide beacon still covers a send that is in flight.
  const onHidden = () => {
    if (document?.visibilityState === 'hidden') fire();
  };
  const fire = () => {
    if (ran) return;
    ran = true;
    clearTimeout(timer);
    document?.removeEventListener('visibilitychange', onHidden);
    void runInteraction();
  };
  const start = () => {
    if (started) return;
    started = true;
    for (const type of INTERACTION_EVENTS) remove.call(scope, type, onEvent, true);
    timer = setTimeout(fire, Math.min(windowMs, PHASE_BUDGET_MS.t4));
    document?.addEventListener('visibilitychange', onHidden);
  };
  const onEvent = (event: Event) => {
    if (event.isTrusted) start();
  };
  const runInteraction = async () => {
    const consentTier = options.consentTier ?? 'T1';
    const report = await runSchedule(deferred, {
      env: currentEnvironment(scope),
      context: 'window',
      consentTier,
      grantedPermissions: options.grantedPermissions ?? [],
      phases: ['t4'],
    });
    if (report.results.length === 0) return;
    const sent = await sendPayload(options, scope, context.fetchFn, 'interaction', {
      ...context.base,
      nonce: context.nonce,
      mode: 'delta',
      startedAt: context.base.startedAt,
      finishedAt: new Date().toISOString(),
      signals: report.results,
      ...(report.blobs.length > 0 ? { blobs: toPayloadBlobs(report.blobs) } : {}),
    });
    options.onInteraction?.(
      outcome({
        status: sent.ack?.ok ? 'sent' : 'unacknowledged',
        mode: 'delta',
        payloadId: sent.payloadId,
        planId: context.plan?.planId ?? null,
        envDigest: context.digest,
        report,
        ack: sent.ack,
      }),
    );
  };
  const activation = readProp(readProp(scope, 'navigator'), 'userActivation');
  if (readProp(activation, 'hasBeenActive') === true) {
    start();
    return;
  }
  for (const type of INTERACTION_EVENTS)
    add.call(scope, type, onEvent, { capture: true, passive: true });
}

/**
 * Runs consent-gated (T3) collectors right after the visitor granted `permissions` in the
 * consent UI (call it from that click handler) and sends them as a `delta` payload.
 */
export async function collectAfterConsent(
  options: NunchiOptions & { readonly ids?: readonly SignalId[] },
): Promise<CollectOutcome> {
  try {
    const scope = options.scope ?? globalThis;
    const fetchFn = options.fetch ?? defaultFetch(scope);
    const consentTier = options.consentTier ?? 'T3';
    const summary = readEnvSummary(scope);
    const digest = await envDigest(summary);
    const collectors = (options.collectors ?? registeredCollectors).filter(
      (c) => phaseOf(c) === 't5' && (!options.ids || options.ids.includes(c.id)),
    );
    const startedAt = new Date().toISOString();
    const report = await runSchedule(collectors, {
      env: currentEnvironment(scope),
      context: 'window',
      consentTier,
      grantedPermissions: options.grantedPermissions ?? [],
      phases: ['t5'],
    });
    const grantedPermissions = options.grantedPermissions ?? [];
    const sent = await sendPayload(options, scope, fetchFn, 'consent', {
      payloadVersion: 1,
      sid: options.sid,
      nonce: options.nonce,
      mode: 'delta',
      envDigest: digest,
      sdk: options.build ?? SDK_BUILD,
      registryVersion: REGISTRY_VERSION,
      consentLevel: consentTier,
      ...(grantedPermissions.length > 0 ? { grantedPermissions } : {}),
      startedAt,
      finishedAt: new Date().toISOString(),
      signals: report.results,
      skipped: report.skipped.filter((s) => s.reason !== 'plan'),
      ...(report.blobs.length > 0 ? { blobs: toPayloadBlobs(report.blobs) } : {}),
    });
    return outcome({
      status: sent.ack?.ok ? 'sent' : 'unacknowledged',
      mode: 'delta',
      payloadId: sent.payloadId,
      envDigest: digest,
      report,
      ack: sent.ack,
    });
  } catch (error) {
    return outcome({ status: 'failed', error: toSignalError(error) });
  }
}
