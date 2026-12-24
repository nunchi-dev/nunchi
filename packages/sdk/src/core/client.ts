import { collectors as registeredCollectors } from '../collectors/index.js';
import { REGISTRY_VERSION } from '../generated/signals.js';
import { type ContextOptions, createContextRunners } from '../workers/host.js';
import { envDigest, readEnvSummary } from './env-summary.js';
import { currentEnvironment } from './environment.js';
import { toSignalError } from './errors.js';
import { type MainRunContext, type NonceStep, nonceChain, nonceUnavailable } from './nonce.js';
import type {
  Build,
  CollectionPlan,
  CollectPayload,
  EnvSummary,
  PayloadMode,
  PlanMode,
} from './payload.js';
import { MAX_MOVE_AGE_MS, type PendingBody, PendingStore } from './pending.js';
import { defaultFetch, type FetchLike, PLAN_TIMEOUT_MS, requestPlan } from './plan.js';
import {
  type CssProbeMarkup,
  type ProbeReport,
  runPlanProbes,
  withIceServers,
} from './plan-probes.js';
import { readProp } from './read.js';
import { runCollectors } from './runner.js';
import { PHASE_BUDGET_MS, phaseOf, runSchedule, type ScheduleReport } from './scheduler.js';
import { requestSession, SESSION_RETRY_DELAYS_MS } from './session.js';
import { DEFAULT_LOCK_TTL_MS, singleFlight } from './single-flight.js';
import { fetchUntil, whenStopped } from './stop.js';
import { isTierAllowed } from './tier.js';
import {
  type Ack,
  endpointUrl,
  isSessionFull,
  PayloadSender,
  toPayloadBlobs,
} from './transport.js';
import type {
  Collector,
  RunReport,
  SignalError,
  SignalId,
  SkippedCollector,
  Tier,
} from './types.js';
import { movedPayloadId } from './uuid.js';
import { SDK_BUILD } from './version.js';

export interface NunchiOptions {
  /** Base URL of the ingest API: the SDK posts to `<endpoint>/plan` and `<endpoint>/collect`. */
  readonly endpoint: string;
  /** Session id issued by the server (rendered into the page; the cookie may be HttpOnly). */
  readonly sid: string;
  /**
   * Per-page nonce issued by the server. Payloads consume nonces: the page's first payload uses
   * this one, every later one the nonce the previous answer handed over. Pass the same options to
   * `collectAfterConsent`; a fresh nonce from `POST /session` starts a new chain.
   */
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
  /**
   * The markup of the plan's CSS probes, for a page that does not render them on the server. The
   * SDK puts it on the page, hidden, with the plan's stylesheet until their loads are over.
   * Without it the SDK leaves the CSS probes alone.
   */
  readonly cssProbeMarkup?: CssProbeMarkup;
  /** Called with what the plan's probes requested, once they have ended. */
  readonly onProbes?: (report: ProbeReport) => void;
  readonly build?: Build;
  /** Global scope (default globalThis); injectable for tests. */
  readonly scope?: object;
  readonly fetch?: FetchLike;
  /**
   * Stops the run, for a visitor who deletes the visit or takes back their consent. Once it aborts,
   * no collector starts and nothing more is sent: requests and collectors under way are aborted,
   * neither a retry nor a pagehide beacon follows, what the interaction phase recorded is
   * forgotten, and the payloads kept in the tab are dropped, those of its earlier pages included,
   * so no later page sends them.
   */
  readonly signal?: AbortSignal;
}

export interface CollectOutcome {
  /**
   * sent: acknowledged by ingest. unacknowledged: retries ran out, or the session was full and no
   * new session came back; the payload stays pending, and a later page of the tab sends it (to the
   * session that replaced its own, within an hour, when its own is full). Until then a beacon goes
   * out on pagehide, except to a full session or before the server's Retry-After is over. lost:
   * the payload is gone, for one of three reasons. Ingest refused it for good (400, 403, 409, or a
   * 413 for its size). Or its session was full, and the session the server named did not replace
   * it or was full as well. Or its session was full and no new one came back (or the server asked
   * to wait for over a minute), and the tab could not keep it for a later page: it is larger than
   * `MAX_KEPT_PAYLOAD_CHARS`, the tab keeps too much already, or sessionStorage is unavailable.
   * Accepted: nothing in the page sends it again after the tries of `POST /session` (review
   * sdk-core-r3-1). skipped: plan `none`, or no unused nonce was left for the payload (`error` says so), as for the page's follow-up payloads after
   * one that ingest did not acknowledge. follower: another tab collected. stopped:
   * `NunchiOptions.signal` ended the run before ingest acknowledged a payload. failed: an
   * unexpected error.
   */
  readonly status:
    | 'sent'
    | 'unacknowledged'
    | 'lost'
    | 'skipped'
    | 'follower'
    | 'stopped'
    | 'failed';
  readonly mode: PlanMode;
  readonly payloadId: string | null;
  /**
   * The session the payload was sent to: the page's, or the session the server started when the
   * page's was full (the page's later payloads go there too).
   */
  readonly sid: string | null;
  readonly planId: string | null;
  readonly envDigest: string | null;
  readonly report: ScheduleReport | null;
  readonly ack: Ack | null;
  readonly error: SignalError | null;
}

interface Run {
  readonly outcome: Promise<CollectOutcome>;
  /** Stops the run; aborted by the signal of any call that shares it. */
  readonly stop: AbortController;
}

const inflight = new Map<string, Run>();

/**
 * Collects once per page and session: repeated calls on the same page share the in-flight run
 * (dedup layer 2), other tabs wait for the tab holding the lock, and the collection plan (layer
 * 1) decides which signals are due. The `signal` of any call stops the run that it shares, and a
 * call after that starts a new one.
 */
export function collect(options: NunchiOptions): Promise<CollectOutcome> {
  const { sid, signal } = options;
  const shared = inflight.get(sid);
  if (shared && !shared.stop.signal.aborted) {
    whenStopped(signal, () => shared.stop.abort(signal?.reason));
    return shared.outcome;
  }
  const stop = new AbortController();
  whenStopped(signal, () => stop.abort(signal?.reason));
  const run: Run = {
    stop,
    outcome: runCollection({ ...options, signal: stop.signal }).finally(() => {
      if (inflight.get(sid) === run) inflight.delete(sid);
    }),
  };
  inflight.set(sid, run);
  return run.outcome;
}

function outcome(
  partial: Partial<CollectOutcome> & Pick<CollectOutcome, 'status'>,
): CollectOutcome {
  return {
    mode: 'none',
    payloadId: null,
    sid: null,
    planId: null,
    envDigest: null,
    report: null,
    ack: null,
    error: null,
    ...partial,
  };
}

const isStopped = (options: NunchiOptions): boolean => options.signal?.aborted === true;

/** The fetch of a run: it ends with the run's `signal`. */
function fetchOf(options: NunchiOptions, scope: object): FetchLike | undefined {
  return fetchUntil(options.fetch ?? defaultFetch(scope), options.signal);
}

/** Once the run is stopped, no later page of this tab sends what earlier ones left either. */
function dropLeftWhenStopped({ signal }: NunchiOptions, scope: object): void {
  whenStopped(signal, () => {
    for (const pending of PendingStore.left(scope)) pending.discard();
  });
}

async function runCollection(options: NunchiOptions): Promise<CollectOutcome> {
  const result = await runUntilDone(options);
  // Whatever a stopped run came to short of an acknowledged payload, the caller stopped it.
  return isStopped(options) && result.status !== 'sent' && result.status !== 'follower'
    ? { ...result, status: 'stopped' }
    : result;
}

async function runUntilDone(options: NunchiOptions): Promise<CollectOutcome> {
  try {
    const scope = options.scope ?? globalThis;
    dropLeftWhenStopped(options, scope);
    if (isStopped(options)) return outcome({ status: 'stopped' });
    resendLeft(options, scope);
    const summary = readEnvSummary(scope);
    const digest = await envDigest(summary);
    const flight = await singleFlight(
      options.sid,
      async (lease) => {
        const value = await ownerRun(options, scope, summary, digest, (ms) => lease.setTtl(ms));
        // A plan of none is done; a run skipped for lack of a nonce is not, and must not stop
        // another tab, which has a nonce of its own, from collecting.
        const ok = value.status === 'sent' || (value.status === 'skipped' && value.error === null);
        return {
          value,
          completion: { payloadId: value.payloadId, mode: value.mode, at: Date.now(), ok },
        };
      },
      { scope, ttlMs: DEFAULT_LOCK_TTL_MS },
    );
    if (flight.role === 'owner') return flight.value;
    // The other tab collected in the environment this page has now. A consent payload that this
    // page sends later belongs there, not where the visitor has zoomed or turned the phone to by
    // then (review sdk-core-r6-2).
    nonceChain(options.sid, options.nonce).mainRun ??= { envDigest: digest };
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

/**
 * Resends, unchanged and under their own payload ids and nonces, the payloads that earlier pages of
 * this tab could not get acknowledged (docs/specs/dedup.md, layer 3), whatever their session. They
 * do not use this page's nonce. A payload whose session is full goes to a new session instead.
 */
function resendLeft(options: NunchiOptions, scope: object): void {
  const fetchFn = fetchOf(options, scope);
  const consentTier = options.consentTier ?? 'T1';
  const granted = new Set(options.grantedPermissions ?? []);
  for (const pending of PendingStore.left(scope)) {
    const kept = pending.payload;
    // A payload goes out only under the consent the visitor gives now: one collected under a
    // higher tier or a permission withdrawn since is neither sent nor kept.
    const consented =
      isTierAllowed(kept.consentLevel ?? 'T1', consentTier) &&
      (kept.grantedPermissions ?? []).every((permission) => granted.has(permission));
    if (!consented) {
      pending.discard();
      continue;
    }
    // Not yet: a page that loads once the server's Retry-After is over sends it.
    if (pending.notBefore > Date.now()) {
      pending.release();
      continue;
    }
    // This page has it now: the stop drops it whatever becomes of it here.
    whenStopped(options.signal, () => pending.discard());
    void resendKept(options, scope, fetchFn, pending).catch(() => undefined);
  }
}

async function resendKept(
  options: NunchiOptions,
  scope: object,
  fetchFn: FetchLike | undefined,
  pending: PendingStore,
): Promise<void> {
  if (!pending.sessionFull) {
    const sender = new PayloadSender({
      scope,
      endpoint: options.endpoint,
      fetch: fetchFn,
      pending,
      signal: options.signal,
    });
    if (!isSessionFull(await sender.send())) return;
  }
  await moveToNewSession(options, scope, fetchFn, pending);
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
  // Stopped while this tab waited for another one's run.
  if (isStopped(options)) return outcome({ status: 'stopped', envDigest: digest });
  // A page whose payloads used up its nonces can send nothing more: a repeated run asks for no
  // plan and runs no collector.
  const chain = nonceChain(options.sid, options.nonce);
  if (chain.exhausted) {
    return outcome({ status: 'skipped', envDigest: digest, error: nonceUnavailable('main') });
  }
  const fetchFn = fetchOf(options, scope);
  const consentTier = options.consentTier ?? 'T1';
  const build = options.build ?? SDK_BUILD;
  type MainRun = { readonly result: CollectOutcome; readonly arm?: () => void };
  // The whole run holds the page's open nonce: the plan is asked for with it (a repeated run on
  // the page gets the nonce of the previous answer, not the consumed page nonce), and the payload
  // consumes it.
  const step = await chain.run(async (nonce, sid): Promise<NonceStep<MainRun>> => {
    const startedAt = new Date().toISOString();
    const lastPlanId = sessionValue(scope, lastPlanKey(options.sid));
    const planUrl = endpointUrl(options.endpoint, 'plan', scope);
    const plan = await requestPlan({
      url: planUrl,
      fetch: fetchFn,
      timeoutMs: options.planTimeoutMs ?? PLAN_TIMEOUT_MS,
      request: {
        planRequestVersion: 1,
        sid,
        nonce,
        sdk: build,
        registryVersion: REGISTRY_VERSION,
        consentLevel: consentTier,
        envDigest: digest,
        env: summary,
        ...(lastPlanId ? { lastPlanId } : {}),
      },
    });
    // Unless something was sent with the nonce, a later run of the page may use it.
    const stopped = (tried = false) => ({
      value: { result: outcome({ status: 'stopped', envDigest: digest }) },
      next: tried ? null : nonce,
    });
    if (isStopped(options)) return stopped();
    if (plan) {
      sessionValue(scope, lastPlanKey(options.sid), plan.planId);
      if (plan.lockTtlMs !== undefined) setLockTtl(plan.lockTtlMs);
    }
    if (plan?.mode === 'none') {
      // Nothing is sent: the nonce stays open for the next payload of the page. When that is a
      // consent payload and no run of the page sent one, it names this run's environment, not that
      // of the click (review sdk-core-r7-1).
      chain.mainRun ??= { envDigest: digest, planId: plan.planId };
      const result = outcome({
        status: 'skipped',
        mode: 'none',
        planId: plan.planId,
        envDigest: digest,
      });
      return { value: { result }, next: nonce };
    }
    chain.mainRun = { envDigest: digest, ...(plan ? { planId: plan.planId } : {}) };
    const mode: PayloadMode = plan ? (plan.mode as PayloadMode) : 'full';
    // The plan's probes belong to this nonce, which the payload below uses up.
    const probing = runPlanProbes({
      scope,
      probes: plan?.probes,
      planUrl,
      cssProbeMarkup: options.cssProbeMarkup,
      signal: options.signal,
    });
    const iceServers: string[] = [];
    const collectors = withIceServers(
      options.collectors ?? registeredCollectors,
      plan?.probes,
      (urls) => iceServers.push(...urls),
    );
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
        whenStopped(options.signal, () => collector.unobserve?.(env));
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
            ...(options.signal ? { stop: options.signal } : {}),
            contextRunners:
              options.contexts === false
                ? []
                : createContextRunners(scope, {
                    ...(options.contexts ?? {}),
                    consentTier,
                    grantedPermissions,
                    ...(only ? { only } : {}),
                    ...(options.signal ? { stop: options.signal } : {}),
                    // Contexts run only the caller's collectors, not every registered one.
                    ...(options.collectors ? { collectors: options.collectors } : {}),
                  }),
          });

    const page = pageInfo(scope);
    const base = {
      payloadVersion: 1 as const,
      sid,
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
    const deferred = report?.deferred ?? [];
    const payload: Omit<PendingBody, 'payloadId'> = {
      ...base,
      nonce,
      signals: report?.results ?? [],
      ...(report ? { skipped: skippedOf(report, deferred) } : {}),
      ...(report && report.blobs.length > 0 ? { blobs: toPayloadBlobs(report.blobs) } : {}),
    };
    const outgoing = isStopped(options)
      ? null
      : startPayload(options, scope, fetchFn, 'main', payload);
    // The probes may take seconds more: a visitor who leaves meanwhile has the payload sent with a
    // beacon, or by a later page of the tab, if it is small enough. A full first run is over the
    // 64 KiB that Chromium and WebKit give a beacon, and over what the tab keeps: it is lost there.
    const [{ cssCutOff, ...probed }] = await Promise.all([
      probing,
      plan?.probes ? outgoing?.sender.prepare() : undefined,
    ]);
    // The cut URL may never reach the probe server: the payload tells it too, unless a beacon has
    // already gone out with the body as it was.
    if (outgoing && cssCutOff !== undefined && !isStopped(options)) {
      await outgoing.sender.prepare({ ...payload, probes: { cssCutOff } });
    }
    try {
      options.onProbes?.({ iceServers, ...probed });
    } catch {
      // The page's own error: the run goes on.
    }
    if (!outgoing || isStopped(options)) return stopped(outgoing?.sender.tried);
    const sent = await sendOrMove(options, scope, fetchFn, outgoing.sender, outgoing.pending);
    const result = outcome({
      status: statusOf(sent, options),
      mode,
      payloadId: sent.payloadId,
      sid: sent.sid,
      planId: plan?.planId ?? null,
      envDigest: digest,
      report,
      ack: sent.ack,
    });
    return {
      value: {
        result,
        ...(interactive && deferred.length > 0
          ? { arm: () => armInteraction(options, scope, deferred, { plan, digest, base, fetchFn }) }
          : {}),
      },
      next: nonceAfter(sent, nonce),
      sid: sent.sid,
    };
  });
  if (!step) {
    return outcome({ status: 'skipped', envDigest: digest, error: nonceUnavailable('main') });
  }
  step.value.arm?.();
  return step.value.result;
}

/**
 * A payload's `skipped`: the collectors that did not run, without those the plan left out. The
 * collectors `deferred` to the interaction phase wait for the visitor's interaction and the user
 * activation it gives, and are listed with that reason: when no interaction comes (or the phase is
 * off), their absence is not ambiguous (docs/specs/collect-payload.md). The interaction payload
 * then reports what became of them.
 */
function skippedOf(report: RunReport, deferred: readonly Collector[] = []): SkippedCollector[] {
  return [
    ...report.skipped.filter((s) => s.reason !== 'plan'),
    ...deferred.map((c): SkippedCollector => ({ id: c.id, reason: 'user-activation' })),
  ];
}

/** Whether two reports hold the same results and skips, whatever the timings. */
function sameContent(a: RunReport, b: RunReport): boolean {
  const content = (report: RunReport) =>
    JSON.stringify([report.results.map(({ ms: _ms, ...result }) => result), report.skipped]);
  return content(a) === content(b);
}

/** What became of a payload: its id, the answer and the session it was sent to. */
interface Sent {
  readonly payloadId: string;
  readonly ack: Ack | null;
  readonly sid: string;
  /** No page sends it again: refused for good, or neither this page nor a later one can. */
  readonly lost: boolean;
  /** A request with it was made, so its nonce may be used up. */
  readonly tried: boolean;
}

/** The page's nonce after a payload that had `nonce`: the answer's, or the same when unused. */
function nonceAfter({ ack, tried }: Sent, nonce: string): string | null {
  if (ack?.ok) return ack.nonce ?? null;
  return tried ? null : nonce;
}

/** The outcome status of a payload that was sent (or tried). */
function statusOf(
  sent: Sent,
  options: NunchiOptions,
): 'sent' | 'unacknowledged' | 'lost' | 'stopped' {
  if (sent.ack?.ok) return 'sent';
  if (isStopped(options)) return 'stopped';
  return sent.lost ? 'lost' : 'unacknowledged';
}

/**
 * Whether no page sends the payload again: ingest refused it for good (review sdk-core-r6-3), or
 * only a later page may send it, after a long Retry-After, and this tab does not keep it.
 */
function isLost(ack: Ack | null, sender: PayloadSender, pending: PendingStore): boolean {
  if (ack && !ack.ok && !ack.retryable) return true;
  return sender.deferred && !pending.kept;
}

/** Keeps a payload of this page in the tab, with a sender for it. */
function startPayload(
  options: NunchiOptions,
  scope: object,
  fetchFn: FetchLike | undefined,
  kind: string,
  payload: Omit<PendingBody, 'payloadId'>,
): { readonly pending: PendingStore; readonly sender: PayloadSender } {
  const pending = PendingStore.start(scope, payload.sid, kind, payload);
  const sender = new PayloadSender({
    scope,
    endpoint: options.endpoint,
    fetch: fetchFn,
    pending,
    signal: options.signal,
  });
  return { pending, sender };
}

async function sendPayload(
  options: NunchiOptions,
  scope: object,
  fetchFn: FetchLike | undefined,
  kind: string,
  payload: Omit<PendingBody, 'payloadId'>,
): Promise<Sent> {
  const { pending, sender } = startPayload(options, scope, fetchFn, kind, payload);
  return sendOrMove(options, scope, fetchFn, sender, pending);
}

/**
 * Sends a payload of this page, and moves it to a new session when its own is full. What became
 * of it is worked out here for every kind of payload (review sdk-core-r5-2).
 */
async function sendOrMove(
  options: NunchiOptions,
  scope: object,
  fetchFn: FetchLike | undefined,
  sender: PayloadSender,
  pending: PendingStore,
): Promise<Sent> {
  const { sid } = pending.payload;
  const ack = await sender.send();
  if (!isSessionFull(ack)) {
    const lost = isLost(ack, sender, pending);
    return { payloadId: pending.payloadId, ack, sid, lost, tried: sender.tried };
  }
  const moved = await moveToNewSession(options, scope, fetchFn, pending);
  // No new session took it: a later page moves it only when this tab still keeps it
  // (review sdk-core-r3-1).
  return moved ?? { payloadId: pending.payloadId, ack, sid, lost: !pending.kept, tried: true };
}

/**
 * A session holds at most `PAYLOAD_LIMITS.maxSessionPayloads` payloads, with
 * `maxSessionBodyBytes` of bodies together; past either one ingest answers `413 session-full`
 * (docs/specs/collect-payload.md, "Limits"). The SDK then asks `POST /session`, which starts a
 * new session when the cookie's is full, and sends the payload there once, with the new session's
 * nonce and under a payload id derived from the original's, so a payload moved by two tabs is
 * stored once. It moves only into a session whose `replaced` names the payload's session, and only
 * within an hour of its collection: a session that replaced nothing (the visitor deleted the
 * visit, which clears the cookies but not the tab's sessionStorage) or an older payload drops it
 * (review sdk-core-r4-1). The payload stays kept until that copy replaces it: when no session
 * comes back after a few tries, a later page of the tab (or a repeated run of this one) moves it.
 * Resolves what became of the copy, or `null` when no session took it.
 */
async function moveToNewSession(
  options: NunchiOptions,
  scope: object,
  fetchFn: FetchLike | undefined,
  pending: PendingStore,
): Promise<Sent | null> {
  if (pending.moved || Date.now() - pending.createdAt >= MAX_MOVE_AGE_MS) {
    // A copy that a new session refused as well goes nowhere else, and a payload older than the
    // visit is not stored as new evidence of a later one.
    pending.discard();
    return null;
  }
  pending.countMoveTry();
  const session = await requestSession({
    url: endpointUrl(options.endpoint, 'session', scope),
    fetch: fetchFn,
    retryDelaysMs: SESSION_RETRY_DELAYS_MS,
    signal: options.signal,
  });
  const { payloadId: originalId, ...payload } = pending.payload;
  if (isStopped(options)) {
    pending.discard();
    return null;
  }
  if (!session || session.sid === payload.sid) {
    pending.release();
    return null;
  }
  if (!session.replaced.includes(payload.sid)) {
    pending.discard();
    return null;
  }
  // The copy under the new session replaces the kept payload.
  pending.acknowledge();
  const copy = PendingStore.start(
    scope,
    session.sid,
    pending.kind,
    { ...payload, sid: session.sid, nonce: session.nonce },
    { moved: true, payloadId: movedPayloadId(originalId) },
  );
  const sender = new PayloadSender({
    scope,
    endpoint: options.endpoint,
    fetch: fetchFn,
    pending: copy,
    signal: options.signal,
  });
  const ack = await sender.send();
  // Refused as full there as well, the copy goes nowhere else, and the original is gone already.
  const lost = isLost(ack, sender, copy);
  if (isSessionFull(ack)) copy.discard();
  return { payloadId: copy.payloadId, ack, sid: session.sid, lost, tried: true };
}

const INTERACTION_EVENTS = ['pointerdown', 'keydown', 'touchend'] as const;
const DEFAULT_INTERACTION_WINDOW_MS = 5000;
/**
 * Snapshots of the interaction payload: the first as soon as the window opens, since the first
 * interaction may be a link and the page is gone a few hundred milliseconds later; the second half
 * a second after it, then one per interval.
 */
const SECOND_SNAPSHOT_MS = 500;
const SNAPSHOT_INTERVAL_MS = 1500;

/**
 * T2 signals run only after the visitor interacts with the page (plan §1.3). After the first
 * trusted interaction and an observation window, they are collected and sent as a follow-up
 * payload (`delta`, same plan and envDigest, its own payload id and the nonce the previous answer
 * handed over).
 *
 * A navigation ends the page before an asynchronous collection could finish, so while the window
 * is open the passive collectors (those that observe) are read into a snapshot of the payload, at
 * once and then at short intervals, and the snapshot is armed as the pagehide beacon. The window
 * ends early when the page is hidden (tab switch); the final collection then still runs in the
 * living page. When a beacon already carried a snapshot (a page restored from the back/forward
 * cache) and the final collection found more, the final collection goes as a further follow-up
 * payload.
 */
function armInteraction(
  options: NunchiOptions,
  scope: object,
  deferred: readonly Collector[],
  context: {
    plan: CollectionPlan | null;
    digest: string;
    base: Omit<PendingBody, 'payloadId' | 'nonce' | 'signals'>;
    fetchFn: FetchLike | undefined;
  },
): void {
  const add = readProp(scope, 'addEventListener') as typeof addEventListener | undefined;
  const remove = readProp(scope, 'removeEventListener') as typeof removeEventListener | undefined;
  if (typeof add !== 'function' || typeof remove !== 'function' || isStopped(options)) return;
  const windowMs =
    (options.interaction ? options.interaction.windowMs : undefined) ??
    DEFAULT_INTERACTION_WINDOW_MS;
  const document = readProp(scope, 'document') as Document | undefined;
  const passive = deferred.filter((collector) => typeof collector.observe === 'function');
  let started = false;
  let closeWindow: () => void = () => undefined;
  const windowClosed = new Promise<void>((resolve) => {
    closeWindow = resolve;
  });
  const onHidden = () => {
    if (document?.visibilityState === 'hidden') closeWindow();
  };
  const collectNow = (collectors: readonly Collector[]) =>
    runCollectors(collectors, {
      env: currentEnvironment(scope),
      context: 'window',
      consentTier: options.consentTier ?? 'T1',
      grantedPermissions: options.grantedPermissions ?? [],
      ...(options.signal ? { stop: options.signal } : {}),
    });
  const payloadOf = (
    report: Awaited<ReturnType<typeof collectNow>>,
    nonce: string,
    sid: string,
  ): Omit<PendingBody, 'payloadId'> => ({
    ...context.base,
    // The page's session now: the main payload may have moved it to a new one.
    sid,
    nonce,
    mode: 'delta',
    startedAt: context.base.startedAt,
    finishedAt: new Date().toISOString(),
    signals: report.results,
    skipped: skippedOf(report),
    ...(report.blobs.length > 0 ? { blobs: toPayloadBlobs(report.blobs) } : {}),
  });

  type Step = {
    report: Awaited<ReturnType<typeof collectNow>>;
    sent: Sent | null;
  };
  const run = (nonce: string, sid: string) => async (): Promise<NonceStep<Step>> => {
    let sender: PayloadSender | null = null;
    let pending: PendingStore | null = null;
    /** The report whose payload the sender holds: what goes out under its payload id. */
    let held: Awaited<ReturnType<typeof collectNow>> | null = null;
    let closed = false;
    void windowClosed.then(() => {
      closed = true;
    });
    const arm = async (report: Awaited<ReturnType<typeof collectNow>>) => {
      if (report.results.length === 0 && report.skipped.length === 0) return;
      const payload = payloadOf(report, nonce, sid);
      if (!pending || !sender) {
        ({ pending, sender } = startPayload(
          options,
          scope,
          context.fetchFn,
          'interaction',
          payload,
        ));
        held = report;
        await sender.prepare();
      } else if (await sender.prepare(payload)) {
        held = report;
      }
    };
    // The first snapshot waits one task, not a microtask: the window opens in the capture phase
    // of the first interaction, and every listener of that event must have recorded it first.
    let wait = 0;
    while (!closed && passive.length > 0) {
      await Promise.race([windowClosed, new Promise((resolve) => setTimeout(resolve, wait))]);
      if (!closed && !isStopped(options)) await arm(await collectNow(passive));
      wait = wait === 0 ? SECOND_SNAPSHOT_MS : SNAPSHOT_INTERVAL_MS;
    }
    await windowClosed;
    const report = await collectNow(isStopped(options) ? [] : deferred);
    if (!isStopped(options)) await arm(report);
    const current = sender as PayloadSender | null;
    const kept = pending as PendingStore | null;
    const snapshot = held as Awaited<ReturnType<typeof collectNow>> | null;
    if (!current || !kept) return { value: { report, sent: null }, next: nonce };
    // Stopped: the sender dropped its payload, and nothing is sent or moved. A beacon may have gone.
    if (isStopped(options)) {
      return { value: { report, sent: null }, next: current.tried ? null : nonce };
    }
    let last = nonce;
    let sent = await sendOrMove(options, scope, context.fetchFn, current, kept);
    let sentReport = snapshot ?? report;
    if (sentReport !== report && !sameContent(sentReport, report)) {
      // A beacon fixed an earlier snapshot under the payload id (the page went into the
      // back/forward cache on a link and came back), and the final collection, which found more,
      // could not replace it. It goes as the next follow-up payload, with the nonce the answer
      // handed over; without one, only the snapshot was sent, and that is what the outcome reports.
      const next = sent.ack?.ok ? sent.ack.nonce : undefined;
      if (next) {
        last = next;
        sent = await sendPayload(
          options,
          scope,
          context.fetchFn,
          'interaction',
          payloadOf(report, next, sent.sid),
        );
        sentReport = report;
      }
    }
    return {
      value: { report: sentReport, sent },
      next: nonceAfter(sent, last),
      sid: sent.sid,
    };
  };

  const begin = () => {
    if (started) return;
    started = true;
    for (const type of INTERACTION_EVENTS) remove.call(scope, type, onEvent, true);
    if (isStopped(options)) return;
    options.signal?.addEventListener('abort', closeWindow, { once: true });
    const timer = setTimeout(closeWindow, Math.min(windowMs, PHASE_BUDGET_MS.t4));
    document?.addEventListener('visibilitychange', onHidden);
    void windowClosed.then(() => {
      clearTimeout(timer);
      document?.removeEventListener('visibilitychange', onHidden);
    });
    const chain = nonceChain(options.sid, options.nonce);
    void chain
      .run((nonce, sid) => run(nonce, sid)())
      .then(
        (step) => {
          if (!step) {
            options.onInteraction?.(
              outcome({
                status: 'skipped',
                mode: 'delta',
                planId: context.plan?.planId ?? null,
                envDigest: context.digest,
                error: nonceUnavailable('interaction'),
              }),
            );
            return;
          }
          const { report, sent } = step.value;
          if (!sent) return;
          options.onInteraction?.(
            outcome({
              status: statusOf(sent, options),
              mode: 'delta',
              payloadId: sent.payloadId,
              sid: sent.sid,
              planId: context.plan?.planId ?? null,
              envDigest: context.digest,
              report: { ...report, deferred: [], phases: [] },
              ack: sent.ack,
            }),
          );
        },
        (error: unknown) =>
          options.onInteraction?.(outcome({ status: 'failed', error: toSignalError(error) })),
      );
  };
  const onEvent = (event: Event) => {
    if (event.isTrusted) begin();
  };
  const activation = readProp(readProp(scope, 'navigator'), 'userActivation');
  if (readProp(activation, 'hasBeenActive') === true) {
    begin();
    return;
  }
  for (const type of INTERACTION_EVENTS)
    add.call(scope, type, onEvent, { capture: true, passive: true });
}

/** `navigator.userActivation.isActive`, or null where the browser does not have it. */
function isActiveNow(scope: object): boolean | null {
  const isActive = readProp(readProp(readProp(scope, 'navigator'), 'userActivation'), 'isActive');
  return typeof isActive === 'boolean' ? isActive : null;
}

/**
 * Runs consent-gated (T3) collectors right after the visitor granted `permissions` in the
 * consent UI (call it from that click handler) and sends them as a `delta` payload. With
 * `consentTier: 'T4'` it also runs the research signals that start only from that click
 * (`requires.consentCall`: audio.acoustic-response), if the browser still counts the click as an
 * activation when this is called (`navigator.userActivation.isActive`, where it exists);
 * `collect()` never runs them. With `ids`
 * it runs exactly those collectors, whatever their phase: a collector whose behaviour depends on a
 * grant given after the main run, such as `storage.persistence-audit` once the visitor opted in
 * to the research dataset (`grantedPermissions: ['research-contribution']`).
 */
export async function collectAfterConsent(
  options: NunchiOptions & { readonly ids?: readonly SignalId[] },
): Promise<CollectOutcome> {
  try {
    const scope = options.scope ?? globalThis;
    // Read before anything waits: the consent click's activation lasts only a few seconds (about
    // one in Safari).
    const transientActivation = isActiveNow(scope);
    if (isStopped(options)) return outcome({ status: 'stopped', mode: 'delta' });
    const fetchFn = fetchOf(options, scope);
    const consentTier = options.consentTier ?? 'T3';
    const chain = nonceChain(options.sid, options.nonce);
    // The payload belongs to the page's main run and names that run's plan and environment: a
    // digest read now (the visitor zoomed, or turned the phone) would mark the browser as
    // collected in an environment of which this small delta holds next to nothing.
    const runContext = async (): Promise<MainRunContext> =>
      chain.mainRun ?? { envDigest: await envDigest(readEnvSummary(scope)) };
    const ids = options.ids;
    // Without ids: the consent-gated reads (phase t5) and, in research mode, the signals that run
    // only from the consent click (audio.acoustic-response).
    const collectors = (options.collectors ?? registeredCollectors).filter((c) =>
      ids ? ids.includes(c.id) : phaseOf(c) === 't5' || c.requires?.consentCall === true,
    );
    const phases = [...new Set(collectors.map(phaseOf))];
    const grantedPermissions = options.grantedPermissions ?? [];
    // The collectors run only once this page's earlier payloads are done and an unused nonce is
    // available, so a permission read is never collected just to be thrown away.
    const step = await chain.run(async (nonce, sid) => {
      const startedAt = new Date().toISOString();
      const run = await runContext();
      const report = await runSchedule(collectors, {
        env: currentEnvironment(scope),
        context: 'window',
        consentTier,
        grantedPermissions,
        phases,
        consentCall: true,
        ...(transientActivation === null ? {} : { transientActivation }),
        ...(options.signal ? { stop: options.signal } : {}),
      });
      // Nothing was sent with the nonce: the page may use it when the visitor consents again.
      if (isStopped(options)) return { value: null, next: nonce };
      const sent = await sendPayload(options, scope, fetchFn, 'consent', {
        payloadVersion: 1,
        sid,
        nonce,
        mode: 'delta',
        ...run,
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
      return {
        value: { report, sent, run },
        next: nonceAfter(sent, nonce),
        sid: sent.sid,
      };
    });
    if (!step) {
      return outcome({
        status: 'skipped',
        mode: 'delta',
        ...(await runContext()),
        error: nonceUnavailable('consent'),
      });
    }
    if (!step.value) return outcome({ status: 'stopped', mode: 'delta' });
    const { report, sent, run } = step.value;
    return outcome({
      status: statusOf(sent, options),
      mode: 'delta',
      payloadId: sent.payloadId,
      sid: sent.sid,
      ...run,
      report,
      ack: sent.ack,
    });
  } catch (error) {
    return outcome({ status: 'failed', error: toSignalError(error) });
  }
}
