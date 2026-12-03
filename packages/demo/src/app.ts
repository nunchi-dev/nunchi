import type { CollectPayload } from '@nunchi/sdk';
import { REGISTRY_VERSION } from '@nunchi/sdk';
import { isFirefox, replicaSupported, runReplicaSeries } from './audio/silent-replica.js';
import { type DemoConfig, shareOrigin } from './config.js';
import { LiveDataSource } from './data/live-source.js';
import {
  isComplete,
  pendingLayers,
  REPORT_LAYERS,
  type ReportLayer,
  type StorageState,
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
import { footer, header, intro, sectionNav, type TrustState, trustPanel } from './ui/layout.js';
import { networkSection } from './ui/network.js';
import {
  INITIAL_RESEARCH,
  REPLICA_RUNS,
  type ResearchState,
  researchSection,
} from './ui/research.js';
import {
  type RevisitCheck,
  type RevisitStart,
  revisitResultSection,
  revisitSection,
} from './ui/revisit.js';
import { uniquenessSection } from './ui/uniqueness.js';
import { verdictsSection } from './ui/verdicts.js';

export interface AppState {
  readonly i18n: I18n;
  readonly persona: PersonaId;
  readonly report: VisitorReport | null;
  readonly phase: 'loading' | 'done' | 'partial' | 'error';
  readonly payload: CollectPayload | null;
  readonly trust: TrustState;
  readonly shareStatus: string;
  readonly revisitStart: RevisitStart;
  readonly revisitCheck: RevisitCheck;
  readonly research: ResearchState;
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
}

export function createSource(config: DemoConfig, persona: PersonaId): DemoDataSource {
  if (config.apiBase) return new LiveDataSource({ apiBase: config.apiBase });
  return new SampleDataSource({ persona, seed: Math.floor(Math.random() * 2 ** 31) });
}

/** Loading has ended: a layer still missing will not arrive during this page view. */
const settled = (s: AppState): boolean => s.phase === 'partial' || s.phase === 'error';

const pending = (s: AppState): readonly ReportLayer[] =>
  s.report ? pendingLayers(s.report) : REPORT_LAYERS;

const sameJson = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

interface Region {
  readonly element: HTMLElement;
  readonly deps: (state: AppState) => readonly unknown[];
  readonly view: (state: AppState) => Node;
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
  let controller = new AbortController();

  let state: AppState = {
    i18n: i18n(detectLocale(env.location.search, env.languages)),
    persona,
    report: null,
    phase: 'loading',
    payload: null,
    trust: {
      storage: null,
      sample: source.kind === 'sample',
      confirmDelete: false,
      busy: false,
      message: '',
      ended: false,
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

  /**
   * Whether the server ever showed this page its session: a report arrived. Only such a session
   * can be said to have ended or to be deleted. Without a report, "not found" and "nothing stored"
   * may as well mean that the browser keeps no session cookie, or that the API base is wrong,
   * while the server still holds the visit until its hour ends. A storage action under way is no
   * proof either: deleting is offered before any report.
   */
  const sessionSeen = (): boolean => state.report !== null;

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
      const report = await source.loadReport((partial) => {
        if (signal.aborted) return;
        learnServerTime(partial);
        // A storage state that the last report already had changes nothing: it must neither
        // rebuild the panel nor undo what the visitor did since that report was sent.
        const storage = partial.storage;
        const changed =
          !sameJson(storage, state.trust.storage) && !sameJson(storage, state.report?.storage);
        set({
          report: partial,
          ...(changed ? { trust: { ...state.trust, storage } } : {}),
          payload: source.rawPayload(),
        });
      }, signal);
      if (signal.aborted) return;
      learnServerTime(report);
      set({ report, phase: isComplete(report) ? 'done' : 'partial', payload: source.rawPayload() });
    } catch (error) {
      // Loading was stopped on purpose; whatever the abort broke on the way is no failure.
      if (signal.aborted || (error instanceof DataSourceError && error.code === 'aborted')) return;
      // The server no longer has the session, for example because a deletion went through while
      // this poll was under way: the visit has ended, and what arrived stays on the page. A 404
      // for a session this page never saw is a failure to load, not a deletion (sessionSeen).
      if (error instanceof DataSourceError && error.code === 'not-found' && sessionSeen()) {
        set({ phase: settledPhase(), trust: { ...state.trust, ended: true } });
        return;
      }
      set({ phase: 'error' });
    }
  };

  const settledPhase = (): AppState['phase'] =>
    state.report && isComplete(state.report) ? 'done' : 'partial';

  /** Stops loading: what has arrived stays on the page, and the rest will not arrive. */
  const stopLoading = () => {
    controller.abort();
    if (state.phase === 'loading') set({ phase: settledPhase() });
  };

  const checkRevisit = async () => {
    if (!revisitId) return;
    try {
      set({ revisitCheck: { phase: 'done', result: await source.checkRevisit(revisitId) } });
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
    set({
      persona,
      report: null,
      phase: 'loading',
      payload: null,
      trust: {
        storage: null,
        sample: source.kind === 'sample',
        confirmDelete: false,
        busy: false,
        message: '',
        ended: false,
      },
      revisitStart: { phase: 'idle' },
      shareStatus: '',
    });
    env.history?.replaceState(null, '', urlWith({ persona: next }));
    void load();
  };

  /**
   * Runs a storage action. When the server no longer has the session (nothing kept, or "not found"
   * after a deletion or once the visit's hour is over), the visit has ended: the controls that need
   * the session say so instead of failing with "please try again". That holds only for a session
   * this page has seen (sessionSeen). For one it has not, "not found" is a plain failure, and
   * "nothing stored" says only that the browser's cookies lead to nothing: the page says exactly
   * that and keeps what it knew. `focus` is where focus goes when the control that had it is gone.
   */
  const withTrust = async (action: () => Promise<StorageState>, done: string, focus: string) => {
    set({ trust: { ...state.trust, busy: true, message: '' } });
    try {
      const storage = await action();
      // An answer that shows stored data proves the session; "nothing stored" proves it gone only
      // when the session was seen before.
      const known = sessionSeen() || storage.stored;
      set({
        trust: {
          ...state.trust,
          storage: known ? storage : state.trust.storage,
          confirmDelete: false,
          busy: false,
          message: known ? done : state.i18n.t.trust.nothingReached,
          ended: state.trust.ended || (known && !storage.stored),
        },
      });
    } catch (error) {
      const ended = error instanceof DataSourceError && error.code === 'not-found' && sessionSeen();
      const { t } = state.i18n;
      set({
        trust: {
          ...state.trust,
          busy: false,
          message: ended ? t.trust.ended : t.trust.failed,
          ended: state.trust.ended || ended,
        },
      });
    }
    if (state.trust.ended) stopLoading();
    focusById(state.trust.ended ? 'trust-ended' : focus);
  };

  const trustActions = {
    onContribute: (checked: boolean) =>
      void withTrust(
        () => source.setContribution(checked),
        // Opting out reaches the earlier contributions too: say so when there were any.
        !checked && state.trust.storage?.earlierContributions ? state.i18n.t.trust.withdrawn : '',
        'trust-contribute',
      ),
    onWithdraw: () =>
      void withTrust(
        () => source.setContribution(false),
        state.i18n.t.trust.withdrawn,
        'trust-contribute',
      ),
    onDelete: () => {
      set({ trust: { ...state.trust, confirmDelete: true, message: '' } });
      focusById('trust-delete-group');
    },
    onCancelDelete: () => {
      set({ trust: { ...state.trust, confirmDelete: false } });
      focusById('trust-delete');
    },
    // The report keeps loading while the deletion runs, so a deletion that fails loses nothing.
    // One that succeeds ends the visit, and withTrust stops loading then; a poll that learns of
    // it first ends the visit itself (load).
    onConfirmDelete: () =>
      void withTrust(
        async () => {
          const storage = await source.deleteResults();
          set({ revisitStart: { phase: 'idle' } });
          return storage;
        },
        state.i18n.t.trust.deleted,
        'trust-delete',
      ),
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
        const test = await source.startRevisitTest();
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
        const code = error instanceof DataSourceError ? error.code : null;
        if (code === 'not-found' && sessionSeen()) {
          // The session is gone: the section says so instead of offering the test again.
          set({
            revisitStart: { phase: 'idle' },
            trust: { ...state.trust, ended: true, message: state.i18n.t.trust.ended },
          });
          stopLoading();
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

  const regions = {
    header: region(
      (s) => [s.i18n],
      (s) => header(s.i18n, (locale) => urlWith({ lang: locale }), setLocale),
    ),
    intro: region(
      // The pending layers by name: a new report object with the same layers changes nothing here.
      (s) => [s.i18n, pending(s).join(), s.phase, s.persona],
      (s) =>
        intro(
          s.i18n,
          {
            sample: source.kind === 'sample',
            persona: s.persona,
            pending: pending(s),
            phase: s.phase,
          },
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
      (s) => [s.i18n, s.report?.network, settled(s)],
      (s) => networkSection(s.i18n, s.report?.network ?? null, settled(s)),
    ),
    browser: region(
      (s) => [s.i18n, s.report?.browser, s.payload, settled(s)],
      (s) => browserSection(s.i18n, s.report?.browser ?? null, s.payload, settled(s)),
    ),
    verdicts: region(
      (s) => [s.i18n, s.report?.verdicts, settled(s)],
      (s) => verdictsSection(s.i18n, s.report?.verdicts ?? null, settled(s)),
    ),
    uniqueness: region(
      (s) => [s.i18n, s.report?.uniqueness, s.shareStatus, settled(s)],
      (s) => uniquenessSection(s.i18n, s.report?.uniqueness ?? null, shareActions(), settled(s)),
    ),
    adapters: region(
      (s) => [s.i18n, s.report?.adapters, settled(s)],
      (s) => adaptersSection(s.i18n, s.report?.adapters ?? null, settled(s)),
    ),
    revisitResult: region(
      (s) => [s.i18n, s.revisitCheck],
      (s) => revisitResultSection(s.i18n, s.revisitCheck) ?? document.createDocumentFragment(),
    ),
    revisit: region(
      (s) => [s.i18n, s.revisitStart, s.trust.ended],
      (s) => revisitSection(s.i18n, s.revisitStart, revisitActions, s.trust.ended),
    ),
    research: region(
      (s) => [s.i18n, s.research],
      (s) => researchSection(s.i18n, s.research, research.env, research),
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
    for (const r of Object.values(regions)) {
      const deps = r.deps(state);
      if (r.last && deps.length === r.last.length && deps.every((d, i) => d === r.last?.[i]))
        continue;
      r.last = deps;
      replaceChildren(r.element, r.view(state));
    }
  }

  update();
  const ready = (async () => {
    await load();
    await checkRevisit();
  })();

  return {
    state: () => state,
    ready,
    setLocale,
    destroy: () => controller.abort(),
  };
}
