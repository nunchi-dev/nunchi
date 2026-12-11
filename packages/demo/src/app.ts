import { REGISTRY_VERSION } from '@nunchi/sdk';
import { isFirefox, replicaSupported, runReplicaSeries } from './audio/silent-replica.js';
import { forgetVisit, sdkCollect } from './collect/sdk.js';
import { type DemoConfig, shareOrigin } from './config.js';
import { type Collection, NOT_COLLECTED } from './data/collection.js';
import { LiveDataSource } from './data/live-source.js';
import {
  ANALYSIS_LAYERS,
  isComplete,
  outdatedLayers,
  pendingLayers,
  REPORT_LAYERS,
  type ReportLayer,
  type StorageState,
  tooFewToCompare,
  type VisitorReport,
} from './data/model.js';
import { SampleDataSource } from './data/sample-source.js';
import { DataSourceError, type DemoDataSource } from './data/source.js';
import { detectLocale, type I18n, i18n, type Locale } from './i18n/index.js';
import { NOTHING_STORED } from './mock/generate.js';
import { isPersonaId, type PersonaId } from './mock/personas.js';
import { bucketLabel, cardSlug, renderCardSvg, shareCardFrom, shareUrl } from './share/card.js';
import { canShare, download, share, svgToPng } from './share/export.js';
import { adaptersSection } from './ui/adapters.js';
import { browserSection } from './ui/browser.js';
import { copyText } from './ui/components.js';
import { focusById, h, replaceChildren } from './ui/dom.js';
import {
  endedNote,
  footer,
  header,
  intro,
  loadingStatus,
  type StorageAction,
  sectionNav,
  type TrustState,
  trustPanel,
} from './ui/layout.js';
import { networkSection } from './ui/network.js';
import {
  INITIAL_RESEARCH,
  REPLICA_RUNS,
  type ResearchState,
  researchAlert,
  researchControls,
  researchResults,
  researchSection,
} from './ui/research.js';
import {
  comparisonAlert,
  type RevisitCheck,
  type RevisitStart,
  revisitResultSection,
  revisitSection,
} from './ui/revisit.js';
import { missingValuesNote, sentList, sentNotes, sentSection, sentStatus } from './ui/sent.js';
import { uniquenessSection } from './ui/uniqueness.js';
import { verdictsSection } from './ui/verdicts.js';
import type { VisitChannel } from './visits.js';

export interface AppState {
  readonly i18n: I18n;
  readonly persona: PersonaId;
  readonly report: VisitorReport | null;
  readonly phase: 'loading' | 'done' | 'partial' | 'error';
  /** For `error`: why the results could not be loaded, when that is known. */
  readonly failure: LoadFailure | null;
  /** What the page read from the browser, and everything it sent about it. */
  readonly collection: Collection;
  readonly trust: TrustState;
  readonly shareStatus: string;
  readonly revisitStart: RevisitStart;
  readonly revisitCheck: RevisitCheck;
  readonly research: ResearchState;
}

export interface LoadFailure {
  readonly code: DataSourceError['code'];
  /** How long the server asks to wait. */
  readonly retryAfterMs: number | null;
}

export interface AppEnv {
  readonly location: Pick<Location, 'origin' | 'pathname' | 'search' | 'host'>;
  readonly languages: readonly string[];
  readonly userAgent: string;
  readonly history?: Pick<History, 'replaceState'>;
  /** Builds the data source; the default picks live or sample data from the config. */
  readonly createSource?: (config: DemoConfig, persona: PersonaId) => DemoDataSource;
  /** The clock the page reads times against; the default is the system clock. */
  readonly now?: () => Date;
  /** The other tabs of this browser. */
  readonly visits?: VisitChannel;
}

export function createSource(config: DemoConfig, persona: PersonaId): DemoDataSource {
  const { apiBase } = config;
  if (apiBase)
    return new LiveDataSource({
      apiBase,
      collect: sdkCollect({ apiBase }),
      forget: forgetVisit,
    });
  return new SampleDataSource({ persona, seed: Math.floor(Math.random() * 2 ** 31) });
}

/** Loading has ended: a layer still missing will not arrive during this page view. */
const settled = (s: AppState): boolean => s.phase === 'partial' || s.phase === 'error';

const pending = (s: AppState): readonly ReportLayer[] =>
  s.report ? pendingLayers(s.report) : REPORT_LAYERS;

/** The status line: how far the loading is. */
const statusOf = (s: AppState): string =>
  loadingStatus(s.i18n, {
    pending: pending(s),
    phase: s.phase,
    failure: s.failure,
    reported: s.report !== null,
    outdated: s.report ? outdatedLayers(s.report) : [],
    ended: s.trust.ended !== null,
    retryAt: s.collection.phase === 'waiting' ? s.collection.retryAt : null,
  });

/**
 * What a section says in place of a layer that is missing: null while the layer may still arrive,
 * afterwards why it did not. It never reads as if the layer had come out empty.
 */
function absence(s: AppState, layer: ReportLayer): string | null {
  const { t } = s.i18n;
  if (s.report?.[layer]) return null;
  if (s.trust.ended) return t.common.notBeforeEnd;
  if (!settled(s)) return null;
  const note = layer === 'browser' ? missingValuesNote(s.i18n, s.collection) : null;
  // The server did not answer any more: what it has of this part is not known.
  if (s.phase === 'error') return note ?? t.common.notArrived;
  if (note !== null) return note;
  return ANALYSIS_LAYERS.has(layer) ? t.common.notAnalysed : t.common.notReady;
}

/** What the uniqueness section says without figures (absence): that the sample is too small, too. */
function uniquenessNote(s: AppState): string | null {
  if (!s.report || !tooFewToCompare(s.report)) return absence(s, 'uniqueness');
  const tu = s.i18n.t.uniqueness;
  return s.report.browser === null ? tu.nothingToCompare : tu.tooFew;
}

/** What the report has of the analysis is of an earlier one: the next one is due. */
const outdated = (s: AppState): boolean => s.report?.analysis === 'previous';

const sameJson = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

interface Region {
  readonly element: HTMLElement;
  readonly deps: (state: AppState) => readonly unknown[];
  /** The new content of the element; null when the view changed it in place. */
  readonly view: (state: AppState) => Node | null;
  last: readonly unknown[] | null;
}

export interface App {
  readonly state: () => AppState;
  readonly ready: Promise<void>;
  setLocale(locale: Locale): void;
  destroy(): void;
}

export function startApp(root: HTMLElement, config: DemoConfig, env: AppEnv): App {
  const params = new URLSearchParams(env.location.search);
  const requestedPersona = params.get('persona') ?? '';
  const revisitId = params.get('revisit');
  const makeSource = env.createSource ?? createSource;
  const now = env.now ?? (() => new Date());
  // Retention times are the server's, so they are compared with the server's clock: how far it is
  // ahead of this page's is learnt from the generatedAt of each report. (The Date header would
  // do, but a cross-origin API does not expose it.)
  let serverOffsetMs = 0;
  const serverNow = () => new Date(now().getTime() + serverOffsetMs);
  const learnServerTime = (report: VisitorReport) => {
    const at = Date.parse(report.generatedAt);
    if (Number.isFinite(at)) serverOffsetMs = at - now().getTime();
  };
  let persona: PersonaId = isPersonaId(requestedPersona) ? requestedPersona : config.samplePersona;
  let source = makeSource(config, persona);
  // Sample data is each tab's own.
  const otherTabs = source.kind === 'live' ? env.visits : undefined;
  let controller = new AbortController();

  let state: AppState = {
    i18n: i18n(detectLocale(env.location.search, env.languages)),
    persona,
    report: null,
    phase: 'loading',
    failure: null,
    collection: NOT_COLLECTED,
    trust: {
      storage: null,
      sample: source.kind === 'sample',
      confirmDelete: false,
      busy: false,
      message: '',
      failedAction: null,
      ended: null,
    },
    shareStatus: '',
    revisitStart: { phase: 'idle' },
    revisitCheck: revisitId ? { phase: 'loading' } : { phase: 'none' },
    research: INITIAL_RESEARCH,
  };

  const set = (patch: Partial<AppState>) => {
    state = { ...state, ...patch };
    update();
  };

  // ── The session, as this page knows it ────────────────────────────────────────────────────────
  /**
   * Proof that the server has, or had, a session for this page: a call that only a session can
   * answer succeeded. Every such call goes through `session` below, which records it, so the proof
   * is collected in one place. Without proof, "not found" and "nothing stored" may only mean that
   * the browser keeps no session cookie, or that the API base is wrong, while the server still
   * holds the visit until its hour ends: the page must not say then that data was deleted. A
   * storage action under way is no proof either, because deleting is offered before any report.
   */
  let sessionProven = false;
  const proves = <T>(value: T): T => {
    sessionProven = true;
    return value;
  };
  const session = {
    loadReport: (onUpdate: (report: VisitorReport) => void, signal: AbortSignal) => {
      const loading = source;
      return loading
        .loadReport(
          (report) => {
            // Once loading has stopped, what still arrives counts for nothing.
            if (!signal.aborted) onUpdate(proves(report));
          },
          signal,
          (collection) => {
            // Unlike the report: what was sent, and that nothing more is, still counts.
            if (loading === source) set({ collection });
          },
        )
        .then((report) => (signal.aborted ? report : proves(report)));
    },
    setContribution: async (contribute: boolean) => {
      const storage = await source.setContribution(contribute);
      // A state that shows stored data proves the session; "nothing stored" proves nothing.
      return storage.stored ? proves(storage) : storage;
    },
    deleteResults: () => source.deleteResults(),
    startRevisitTest: async () => proves(await source.startRevisitTest()),
    checkRevisit: async (testId: string) => proves(await source.checkRevisit(testId)),
  };

  /**
   * What the page may still show once the visit has ended: the contributions, this visit's and
   * the earlier ones, as the server last listed them, and nothing else.
   */
  const lastListed = (storage: StorageState | null): StorageState | null =>
    storage && (storage.contributing || storage.earlierContributions)
      ? {
          ...NOTHING_STORED,
          stored: true,
          contributing: storage.contributing,
          retainUntil: storage.contributing ? storage.retainUntil : null,
          earlierContributions: storage.earlierContributions,
        }
      : null;

  /**
   * Ends the visit for this page. Every way a visit ends goes through here: a deletion that the
   * server answered, a storage state with nothing stored, and "not found" for a proven session.
   * From then on these hold, in whatever order answers still arrive:
   * - loading has stopped, and no report, test or storage state that arrives later brings the
   *   visit back;
   * - nothing more about the visitor's browser is sent, by this page or by a later one of the tab;
   * - the page no longer shows this visit's deletion time or test, and it claims nothing about
   *   what the server keeps. An answer proves only what this browser's cookies reach, and cookies
   *   can be cleared or blocked while the server keeps the data;
   * - contributing and the re-visit test are no longer offered;
   * - the verdict is page state, set once: no later answer changes it. It is `gone` only when the
   *   server answered this page's own deletion for a session the page had proof of. Anything else
   *   is `unreached`: "not found" tells the page only that the cookies no longer reach the visit,
   *   not why (its hour may have ended, the cookies may have been cleared, or another tab deleted
   *   it), and a deletion answered without proof may have reached nothing;
   * - contributions, this visit's included, stay on the page only as the server last listed them,
   *   which may have changed since: another tab may have deleted them, and cleared cookies no
   *   longer reach them. So the box of a visit that contributed is not shown unticked, as if it
   *   did not. The visitor cookie alone may still reach them, so withdrawing and deleting stay
   *   offered, and their answers say what they found (withTrust);
   * - what the last storage action came to stays on the page: what its answer said, or that there
   *   was no confirmation, in words that ask to try again only what is still offered
   *   (statusMessage). So the page reads the same whether that came before the end or after it.
   *
   * `answer` is the storage state the server sent, when it sent one. `said` is the status message
   * for the answer that ended the visit. `ownDeletion` marks the answer to this page's deletion.
   * `reachesNothing` is the server's word that neither cookie reaches anything, earlier
   * contributions included (an opt-out answered "not found"): the page then shows nothing of what
   * it knew.
   */
  const closeVisit = ({
    answer = null,
    said = state.trust.message,
    patch = {},
    ownDeletion = false,
    reachesNothing = false,
  }: {
    readonly answer?: StorageState | null;
    readonly said?: string;
    readonly patch?: Partial<TrustState>;
    readonly ownDeletion?: boolean;
    readonly reachesNothing?: boolean;
  } = {}) => {
    controller.abort();
    source.stopCollecting?.();
    const ended = state.trust.ended ?? (ownDeletion && sessionProven ? 'gone' : 'unreached');
    set({
      phase: state.phase === 'loading' ? settledPhase() : state.phase,
      revisitStart: { phase: 'idle' },
      trust: {
        ...state.trust,
        ...patch,
        // What the page last heard of the contributions: this answer, or what the panel
        // shows (the first report sets it, and every later answer replaces it).
        storage: reachesNothing ? null : lastListed(answer ?? state.trust.storage),
        message: said,
        ended,
      },
    });
  };

  /** This page's own deletion, as long as it is under way. */
  let deletion: Promise<void> = Promise.resolve();

  /**
   * Ends the visit because a poll or a test start found its session gone. While this page's own
   * deletion is under way, that is most likely what it did, so its answer decides: one that worked
   * ends the visit as a deletion, and after one that failed the visit ends all the same.
   */
  const lostSession = async () => {
    await deletion;
    if (!state.trust.ended) closeVisit();
  };

  const urlWith = (changes: Record<string, string | null>): string => {
    const next = new URLSearchParams(env.location.search);
    for (const [key, value] of Object.entries(changes)) {
      if (value === null) next.delete(key);
      else next.set(key, value);
    }
    // Only the query, resolved against the page's own address: the path itself would read as
    // another host when it starts with two slashes (`//host/`).
    return `?${next.toString()}`;
  };

  const origin = () => shareOrigin(config, env.location.origin);
  const host = () => (config.publicOrigin ? new URL(config.publicOrigin).host : env.location.host);

  // ── Actions ───────────────────────────────────────────────────────────────────────────────────
  // The page changes first, then the address bar records the choice.
  const setLocale = (locale: Locale) => {
    set({ i18n: i18n(locale) });
    env.history?.replaceState(null, '', urlWith({ lang: locale }));
  };

  const load = async () => {
    controller.abort();
    controller = new AbortController();
    const signal = controller.signal;
    try {
      const report = await session.loadReport((partial) => {
        learnServerTime(partial);
        // Only the server's answer to a storage action settles one: until then, a report changes
        // nothing the page shows about storage. It shows only part of what an action did (not the
        // cookie that withdrawing needs, say), and may have been sent before it took effect.
        const { storage } = partial;
        const unsettled = state.trust.busy || state.trust.failedAction !== null;
        // Nor does a storage state that the last report already had: it must neither rebuild the
        // panel nor undo what the visitor did since that report was sent.
        const changed =
          !unsettled &&
          !sameJson(storage, state.trust.storage) &&
          !sameJson(storage, state.report?.storage);
        set({
          report: partial,
          ...(changed ? { trust: { ...state.trust, storage } } : {}),
        });
      }, signal);
      if (signal.aborted) return;
      learnServerTime(report);
      set({ report, phase: isComplete(report) ? 'done' : 'partial' });
    } catch (error) {
      // Loading was stopped on purpose; whatever the abort broke on the way is no failure.
      if (signal.aborted || (error instanceof DataSourceError && error.code === 'aborted')) return;
      // "Not found" for a proven session: the cookies no longer reach it (lostSession). What
      // arrived stays on the page. For a session without proof it is a failure to load
      // (sessionProven).
      if (error instanceof DataSourceError && error.code === 'not-found' && sessionProven) {
        await lostSession();
        return;
      }
      const failure =
        error instanceof DataSourceError
          ? { code: error.code, retryAfterMs: error.retryAfterMs ?? null }
          : null;
      set({ phase: 'error', failure });
    }
  };

  const settledPhase = (): AppState['phase'] =>
    state.report && isComplete(state.report) ? 'done' : 'partial';

  const checkRevisit = async () => {
    if (!revisitId) return;
    // The comparison needs the session: once the visit has ended it cannot be made.
    if (state.trust.ended) {
      set({ revisitCheck: { phase: 'error', code: 'failed' } });
      return;
    }
    try {
      set({ revisitCheck: { phase: 'done', result: await session.checkRevisit(revisitId) } });
    } catch (error) {
      const code =
        error instanceof DataSourceError &&
        (error.code === 'expired' || error.code === 'not-found' || error.code === 'not-ready')
          ? error.code
          : 'failed';
      set({ revisitCheck: { phase: 'error', code } });
    }
  };

  const setPersona = (next: PersonaId) => {
    persona = next;
    source = makeSource(config, persona);
    sessionProven = false;
    set({
      persona,
      report: null,
      phase: 'loading',
      failure: null,
      collection: NOT_COLLECTED,
      trust: {
        storage: null,
        sample: source.kind === 'sample',
        confirmDelete: false,
        busy: false,
        message: '',
        failedAction: null,
        ended: null,
      },
      revisitStart: { phase: 'idle' },
      shareStatus: '',
    });
    env.history?.replaceState(null, '', urlWith({ persona: next }));
    void load();
  };

  /**
   * Runs a storage action and takes its answer, which may arrive after the visit has ended (a
   * poll or a test start found the session gone meanwhile). `kind` says what the action is,
   * because "not found" means something different for each:
   * - `delete`: a deletion the server answered ends the visit, whatever the answer says. So does
   *   any answer with nothing stored: see closeVisit for what holds from then on. A deletion is
   *   never answered "not found" (demo API), so nothing says that such an answer deleted anything,
   *   and it counts as a failure too.
   * - `opt-out` and `withdraw`: the server answers "not found" only when neither cookie reaches a
   *   session or a contribution (demo API). The visit ends with nothing of it left on the page,
   *   earlier contributions included, and the page says nothing could be withdrawn.
   * - otherwise "not found" ends the visit only for a proven session, and is a plain failure
   *   without proof.
   * Once the visit has ended, no answer brings it back or changes the verdict. A failure is kept
   * as state until the server answers a storage action. Until then the page cannot know what took
   * effect, so it says that, and nothing about what is kept: neither a report (load) nor the end
   * of the visit changes it. The box keeps the state confirmed last, so using it again repeats
   * the action instead of undoing it.
   */
  const withTrust = async ({
    action,
    done,
    focus,
    kind,
  }: {
    readonly action: () => Promise<StorageState>;
    /** What the page says when the server answers: only what the answer proves (closeVisit). */
    readonly done: string;
    /** Where focus goes when the control that had it is gone. */
    readonly focus: string;
    readonly kind: StorageAction;
  }) => {
    const started = state.trust;
    set({ trust: { ...state.trust, busy: true, message: '' } });
    let before = state.trust;
    try {
      const storage = await action();
      before = state.trust;
      const patch = { confirmDelete: false, busy: false, failedAction: null };
      if (kind === 'delete' || !storage.stored || state.trust.ended) {
        closeVisit({ answer: storage, said: done, patch, ownDeletion: kind === 'delete' });
        if (kind === 'delete') otherTabs?.tell('deleted');
      } else {
        set({ trust: { ...state.trust, ...patch, storage, message: done } });
      }
    } catch (error) {
      before = state.trust;
      const notFound = error instanceof DataSourceError && error.code === 'not-found';
      if (notFound && (kind === 'opt-out' || kind === 'withdraw')) {
        closeVisit({
          said: state.i18n.t.trust.withdrawUnreached,
          patch: { busy: false, failedAction: null },
          reachesNothing: true,
        });
      } else if (notFound && sessionProven) {
        // The note that closeVisit shows says what "not found" means.
        const failedAction = kind === 'delete' ? kind : state.trust.failedAction;
        closeVisit({ patch: { confirmDelete: false, busy: false, failedAction } });
      } else {
        // The question closes, as after an answer: the message names the button it stands in for.
        set({
          trust: { ...state.trust, confirmDelete: false, busy: false, failedAction: kind },
        });
      }
    }
    // Focus that the panel took away goes to the note when this answer ended the visit, so that
    // the reason is read out. A question that closed gives it back to its button. Otherwise the
    // note has it if the visit ended meanwhile; later on, the box is off and Delete is there.
    const { ended } = state.trust;
    if (ended && !before.ended) focusById('trust-ended');
    else if (before.confirmDelete) focusById('trust-delete');
    else if (ended) focusById(started.ended ? 'trust-delete' : 'trust-ended');
    else focusById(focus);
  };

  const trustActions = {
    onContribute: (checked: boolean) =>
      void withTrust({
        action: () => session.setContribution(checked),
        // Opting out reaches the earlier contributions too: say so when there were any.
        done:
          !checked && state.trust.storage?.earlierContributions ? state.i18n.t.trust.withdrawn : '',
        focus: 'trust-contribute',
        kind: checked ? 'opt-in' : 'opt-out',
      }),
    onWithdraw: () =>
      void withTrust({
        action: () => session.setContribution(false),
        done: state.i18n.t.trust.withdrawn,
        focus: 'trust-contribute',
        kind: 'withdraw',
      }),
    onDelete: () => {
      set({ trust: { ...state.trust, confirmDelete: true, message: '' } });
      focusById('trust-delete-group');
    },
    onCancelDelete: () => {
      set({ trust: { ...state.trust, confirmDelete: false } });
      focusById('trust-delete');
    },
    // The report keeps loading while the deletion runs, so a deletion that fails loses nothing.
    // One that the server answers ends the visit (closeVisit), also when a poll learns of it first
    // (lostSession).
    onConfirmDelete: () => {
      // Before this page stops: a tab that waits for its turn to collect would take over then. And
      // whatever comes of the deletion: the visitor wants nothing more sent.
      otherTabs?.tell('stop');
      deletion = withTrust({
        action: () => session.deleteResults(),
        done: state.i18n.t.trust.deleted,
        focus: 'trust-delete',
        kind: 'delete',
      });
    },
  };

  const currentCard = () =>
    state.report?.uniqueness ? shareCardFrom(state.report.uniqueness) : null;

  const shareActions = () => ({
    canShare: canShare(),
    status: state.shareStatus,
    onSave: async () => {
      const card = currentCard();
      if (!card) return;
      try {
        const png = await svgToPng(renderCardSvg(state.i18n, card, host()));
        download(png, `nunchi-${cardSlug(card)}.png`);
        set({ shareStatus: state.i18n.t.uniqueness.share.saved });
      } catch {
        set({ shareStatus: state.i18n.t.uniqueness.share.failed });
      }
    },
    onShare: async () => {
      const card = currentCard();
      if (!card) return;
      const { t, locale } = state.i18n;
      try {
        const image = await svgToPng(renderCardSvg(state.i18n, card, host()));
        await share({
          title: t.meta.title,
          text: t.uniqueness.share.text(bucketLabel(state.i18n, card.bucket), t.os[card.os]),
          url: shareUrl(origin(), card, locale),
          image,
          filename: `nunchi-${cardSlug(card)}.png`,
        });
      } catch {
        set({ shareStatus: t.uniqueness.share.failed });
      }
    },
    onCopyLink: async () => {
      const card = currentCard();
      if (!card) return;
      const ok = await copyText(shareUrl(origin(), card, state.i18n.locale));
      set({ shareStatus: ok ? state.i18n.t.common.copied : state.i18n.t.uniqueness.share.failed });
    },
  });

  const revisitActions = {
    onStart: async () => {
      set({ revisitStart: { phase: 'starting' } });
      try {
        const test = await session.startRevisitTest();
        // The visit ended while the test was starting, for example by a deletion: the test went
        // with the session, and nothing brings the visit back.
        if (state.trust.ended) return;
        // The link carries the test id and the language. Sample data also needs the sample
        // browser, or the second visit would show (and compare) another one.
        const query = new URLSearchParams({ revisit: test.testId, lang: state.i18n.locale });
        if (source.kind === 'sample') query.set('persona', state.persona);
        const url = `${origin()}${env.location.pathname}?${query.toString()}`;
        set({
          revisitStart: { phase: 'ready', test, url, status: '' },
          trust: {
            ...state.trust,
            storage: {
              ...(state.trust.storage ?? NOTHING_STORED),
              stored: true,
              revisitTest: test,
            },
          },
        });
        focusById('revisit-link');
      } catch (error) {
        // The visit ended meanwhile: the section already says so.
        if (state.trust.ended) return;
        const code = error instanceof DataSourceError ? error.code : null;
        if (code === 'not-found' && sessionProven) {
          // The cookies no longer reach the session: the section says so instead of offering the
          // test again.
          await lostSession();
          focusById('revisit-ended');
          return;
        }
        set({
          revisitStart: { phase: 'error', code: code === 'not-ready' ? 'not-ready' : 'failed' },
        });
      }
    },
    onCopy: async () => {
      if (state.revisitStart.phase !== 'ready') return;
      const ok = await copyText(state.revisitStart.url);
      set({
        revisitStart: {
          ...state.revisitStart,
          status: ok ? state.i18n.t.common.copied : state.i18n.t.trust.failed,
        },
      });
    },
    // Only the page forgets the link. Deleting it on the server would delete the whole visit and
    // any contribution with it; the test ends on its own, or the next one replaces it.
    onHide: () => {
      set({ revisitStart: { phase: 'idle' } });
      focusById(state.trust.ended ? 'revisit-ended' : 'revisit-start');
    },
  };

  const research = {
    env: { supported: replicaSupported(), firefox: isFirefox(env.userAgent) },
    onConsent: (checked: boolean) => set({ research: { ...state.research, consent: checked } }),
    onRun: async () => {
      // Tier T4 gate: explicit opt-in on this page, and the click itself is the user activation.
      if (!state.research.consent || state.research.phase === 'running') return;
      set({ research: { ...state.research, phase: 'running', current: 0, runs: [], error: null } });
      try {
        const runs = await runReplicaSeries(REPLICA_RUNS, {}, (index) =>
          set({ research: { ...state.research, current: index } }),
        );
        set({ research: { ...state.research, phase: 'done', runs } });
      } catch (error) {
        set({
          research: {
            ...state.research,
            phase: 'error',
            error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
          },
        });
      }
    },
  };

  // ── Rendering ─────────────────────────────────────────────────────────────────────────────────
  const region = (deps: Region['deps'], view: Region['view']): Region => ({
    element: h('div', { class: 'region' }),
    deps,
    view,
    last: null,
  });

  // The research section's parts each change on their own: an alert that is rebuilt, or moved, is
  // read out again even when it says the same, so the consent box must leave a failure alone.
  const researchParts = {
    controls: region(
      (s) => [s.i18n, s.research.consent, s.research.phase, s.research.current],
      (s) => researchControls(s.i18n, s.research, research.env, research),
    ),
    alert: region(
      (s) => [s.i18n, researchAlert(s.i18n, s.research)],
      (s) => {
        const said = researchAlert(s.i18n, s.research);
        return said === null ? document.createDocumentFragment() : h('p', { role: 'alert' }, said);
      },
    ),
    results: region(
      (s) => [s.i18n, s.research.runs],
      (s) => researchResults(s.i18n, s.research.runs),
    ),
  };

  const sent = sentList();
  const sentParts = {
    status: region(
      (s) => [s.i18n, sentStatus(s.i18n, s.collection)],
      (s) => h('p', { class: 'sent-status' }, sentStatus(s.i18n, s.collection)),
    ),
    list: {
      element: sent.element,
      deps: (s: AppState) => [s.i18n, s.collection.sent],
      view: (s: AppState) => {
        sent.show(s.i18n, s.collection.sent);
        return null;
      },
      last: null,
    } as Region,
    notes: region(
      (s) => [s.i18n, s.collection.phase === 'sample'],
      (s) => sentNotes(s.i18n, s.collection.phase === 'sample'),
    ),
  };

  const regions = {
    header: region(
      (s) => [s.i18n],
      (s) => header(s.i18n, (locale) => urlWith({ lang: locale }), setLocale),
    ),
    intro: region(
      // The status by its text: rebuilt, it would be read out again although it says the same.
      (s) => [s.i18n, statusOf(s), s.persona],
      (s) =>
        intro(
          s.i18n,
          { sample: source.kind === 'sample', persona: s.persona, status: statusOf(s) },
          setPersona,
        ),
    ),
    trust: region(
      (s) => [s.i18n, s.trust],
      (s) => trustPanel(s.i18n, s.trust, config.sourceUrl, trustActions, serverNow()),
    ),
    nav: region(
      (s) => [s.i18n],
      (s) => sectionNav(s.i18n),
    ),
    network: region(
      (s) => [s.i18n, s.report?.network, absence(s, 'network')],
      (s) => networkSection(s.i18n, s.report?.network ?? null, absence(s, 'network')),
    ),
    browser: region(
      (s) => [s.i18n, s.report?.browser, absence(s, 'browser')],
      (s) => browserSection(s.i18n, s.report?.browser ?? null, absence(s, 'browser')),
    ),
    sent: region(
      (s) => [s.i18n],
      (s) =>
        sentSection(
          s.i18n,
          Object.values(sentParts).map(({ element }) => element),
        ),
    ),
    verdicts: region(
      (s) => [s.i18n, s.report?.verdicts, absence(s, 'verdicts'), outdated(s)],
      (s) =>
        verdictsSection(s.i18n, s.report?.verdicts ?? null, absence(s, 'verdicts'), outdated(s)),
    ),
    uniqueness: region(
      (s) => [s.i18n, s.report?.uniqueness, s.shareStatus, uniquenessNote(s), outdated(s)],
      (s) =>
        uniquenessSection(
          s.i18n,
          s.report?.uniqueness ?? null,
          shareActions(),
          uniquenessNote(s),
          outdated(s),
        ),
    ),
    adapters: region(
      (s) => [s.i18n, s.report?.adapters, absence(s, 'adapters'), outdated(s)],
      (s) =>
        adaptersSection(s.i18n, s.report?.adapters ?? null, absence(s, 'adapters'), outdated(s)),
    ),
    revisitResult: region(
      // The end of the visit counts only where it changes the text: a rebuilt alert is read out
      // again, even when it says the same.
      (s) => [
        s.i18n,
        s.revisitCheck,
        comparisonAlert(s.i18n, s.revisitCheck, s.trust.ended !== null),
      ],
      (s) =>
        revisitResultSection(s.i18n, s.revisitCheck, s.trust.ended !== null) ??
        document.createDocumentFragment(),
    ),
    revisit: region(
      (s) => [s.i18n, s.revisitStart, s.trust.ended],
      (s) =>
        revisitSection(s.i18n, s.revisitStart, revisitActions, endedNote(s.i18n, s.trust.ended)),
    ),
    research: region(
      (s) => [s.i18n],
      (s) =>
        researchSection(
          s.i18n,
          research.env,
          Object.values(researchParts).map(({ element }) => element),
        ),
    ),
    footer: region(
      (s) => [s.i18n, s.report?.evidence, s.report?.registryVersion],
      (s) =>
        footer(
          s.i18n,
          s.report?.registryVersion ?? REGISTRY_VERSION,
          s.report?.evidence ?? null,
          config.sourceUrl.replace(/\/tree\/.*$/, ''),
        ),
    ),
  };

  const main = h(
    'main',
    { id: 'main', tabindex: '-1' },
    h('div', { class: 'top' }, regions.intro.element, regions.trust.element),
    regions.revisitResult.element,
    regions.nav.element,
    regions.network.element,
    regions.browser.element,
    regions.sent.element,
    regions.verdicts.element,
    regions.uniqueness.element,
    regions.adapters.element,
    regions.revisit.element,
    regions.research.element,
  );
  replaceChildren(root, regions.header.element, main, regions.footer.element);

  function update(): void {
    const { t, locale } = state.i18n;
    if (document.documentElement.lang !== locale) document.documentElement.lang = locale;
    if (document.title !== t.meta.title) document.title = t.meta.title;
    document.querySelector('meta[name="description"]')?.setAttribute('content', t.meta.description);
    const parts = [...Object.values(researchParts), ...Object.values(sentParts)];
    for (const r of [...parts, ...Object.values(regions)]) {
      const deps = r.deps(state);
      if (r.last && deps.length === r.last.length && deps.every((d, i) => d === r.last?.[i]))
        continue;
      r.last = deps;
      const view = r.view(state);
      if (view) replaceChildren(r.element, view);
    }
  }

  // The visit is this page's too. Once another tab asked to delete it, this one sends nothing more,
  // whatever comes of the deletion. Once it is deleted, the note that ends the visit says that it
  // may have been.
  const unlisten = otherTabs?.listen((news) => {
    if (news === 'deleted') {
      closeVisit();
    } else if (!state.trust.ended) {
      source.stopCollecting?.();
      set({ trust: { ...state.trust, message: state.i18n.t.trust.stoppedElsewhere } });
    }
  });

  update();
  const ready = (async () => {
    await load();
    await checkRevisit();
  })();

  return {
    state: () => state,
    ready,
    setLocale,
    destroy: () => {
      controller.abort();
      source.stopCollecting?.();
      unlisten?.();
    },
  };
}
