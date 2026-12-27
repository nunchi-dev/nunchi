import { REGISTRY_VERSION, type SignalId } from '@nunchi/sdk';
import type { DashboardConfig } from './config.js';
import {
  type AnomalyKind,
  isOsFamily,
  type OsFamily,
  type ReportStats,
  type Severity,
} from './data/model.js';
import {
  LiveStatsSource,
  NOT_SHARED,
  RELAY_UNAUTHORIZED,
  SampleStatsSource,
  SnapshotStatsSource,
  type StatsDataSource,
  StatsSourceError,
} from './data/source.js';
import { detectLocale, type I18n, i18n, LOCALE_NAMES, LOCALES, type Locale } from './i18n/index.js';
import { type Child, focusById, h, replaceChildren } from './ui/dom.js';
import {
  type AnomalyState,
  anomaliesSection,
  distributionSection,
  filtersBar,
  overviewNotice,
  overviewSection,
  rulesSection,
  signalsSection,
} from './ui/views.js';

export function createSource(config: DashboardConfig): StatsDataSource {
  if (config.snapshotUrl) return new SnapshotStatsSource(config.snapshotUrl);
  return config.apiBase ? new LiveStatsSource(config.apiBase) : new SampleStatsSource();
}

/** What the page says about where its figures come from: nothing for a live API. */
function sourceBanner(source: StatsDataSource, { t, f }: I18n): Child {
  if (source.kind === 'sample') return h('p', { class: 'sample-banner' }, t.common.sampleBanner);
  const snapshot = source instanceof SnapshotStatsSource ? source.snapshot : null;
  if (!snapshot) return null;
  const { anomalies } = snapshot;
  const parts = [t.common.snapshotBanner(f.dateTime(snapshot.takenAt))];
  if (anomalies === null) parts.push(t.common.snapshotNoAnomalies);
  else {
    parts.push(t.common.snapshotAnomaliesFrozen);
    if (anomalies.truncated)
      parts.push(t.common.snapshotTruncated(f.number(anomalies.items.length)));
  }
  return h('p', { class: 'sample-banner' }, parts.join(' '));
}

export interface DashboardEnv {
  readonly location: Pick<Location, 'search' | 'pathname'>;
  readonly languages: readonly string[];
  readonly history?: Pick<History, 'replaceState'>;
  readonly createSource?: (config: DashboardConfig) => StatsDataSource;
  /** Where a token the reader gives is kept for the tab (sessionStorage); none keeps it in memory. */
  readonly storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
}

/** The sessionStorage key of the statistics API token. */
export const TOKEN_KEY = 'nunchi-report-token';

interface State {
  readonly i18n: I18n;
  readonly os: OsFamily;
  readonly stats: ReportStats | null;
  /**
   * empty: no statistics have been computed yet (`404 no-stats`), which is no failure. auth: the
   * server wants a token (401), which the reader can give.
   */
  readonly phase: 'loading' | 'ready' | 'empty' | 'error' | 'auth' | 'relayToken';
  /** Whether the server refused the token the reader gave. */
  readonly tokenRefused: boolean;
  readonly signal: SignalId;
  readonly anomalies: AnomalyState;
}

export interface Dashboard {
  readonly ready: Promise<void>;
  state(): State;
  destroy(): void;
}

export function startDashboard(
  root: HTMLElement,
  config: DashboardConfig,
  env: DashboardEnv,
): Dashboard {
  const params = new URLSearchParams(env.location.search);
  const requestedOs = params.get('os');
  const source = (env.createSource ?? createSource)(config);
  const live = source instanceof LiveStatsSource ? source : null;
  const readToken = () => {
    try {
      return env.storage?.getItem(TOKEN_KEY) ?? null;
    } catch {
      return null; // storage that the browser blocks
    }
  };
  live?.setToken(readToken());
  const forgetToken = () => {
    live?.setToken(null);
    try {
      env.storage?.removeItem(TOKEN_KEY);
    } catch {
      // nothing was kept
    }
  };
  const controller = new AbortController();
  let anomalyController = new AbortController();
  let state: State = {
    i18n: i18n(detectLocale(env.location.search, env.languages)),
    os: isOsFamily(requestedOs) ? requestedOs : 'windows',
    stats: null,
    phase: 'loading',
    tokenRefused: false,
    signal: 'render.fonts',
    anomalies: { os: '', kind: '', severity: '', items: [], next: null, phase: 'loading' },
  };

  // Only the query, resolved against the page's own address: the path itself would read as
  // another host when it starts with two slashes (`//host/`).
  const urlWith = (key: string, value: string) => {
    const next = new URLSearchParams(env.location.search);
    next.set(key, value);
    return `?${next.toString()}`;
  };

  // The anomaly list does not wait for the statistics: it has no k-threshold of its own, and it
  // lists operating systems that have no cohort row.
  const loadAnomalies = async (append: boolean) => {
    // Statistics that failed to load are tried again with the list, as the source allows.
    if (state.phase === 'error') void loadStats();
    anomalyController.abort();
    anomalyController = new AbortController();
    const signal = anomalyController.signal;
    const { os, kind, severity, next, items } = state.anomalies;
    // Whether "Show more" held focus: a click does not always focus a button (Safari, Firefox on
    // macOS, a tap, assistive technology), and focus must not move for the reader then.
    const moreHadFocus = append && document.activeElement?.id === 'anomalies-more';
    set({ anomalies: { ...state.anomalies, phase: 'loading' } });
    try {
      const page = await source.loadAnomalies(
        {
          ...(os ? { os } : {}),
          ...(kind ? { kind } : {}),
          ...(severity ? { severity } : {}),
          ...(append && next ? { cursor: next } : {}),
        },
        signal,
      );
      if (signal.aborted) return;
      set({
        anomalies: {
          ...state.anomalies,
          items: append ? [...items, ...page.items] : page.items,
          next: page.next,
          phase: 'ready',
        },
      });
      // On a page that is not the last, the button gets its focus back (replaceChildren). The
      // last page takes the button away, and the list takes the focus it held, where it is.
      if (moreHadFocus && page.next === null) focusById('anomalies-table', { preventScroll: true });
    } catch (error) {
      if (signal.aborted) return;
      const code = error instanceof StatsSourceError ? error.code : null;
      const phase =
        code === NOT_SHARED ? 'unshared' : code === RELAY_UNAUTHORIZED ? 'relayToken' : 'error';
      set({ anomalies: { ...state.anomalies, phase } });
    }
  };

  const loadStats = async () => {
    try {
      const stats = await source.loadStats(controller.signal);
      const os = stats.cohorts.some((c) => c.os === state.os)
        ? state.os
        : (stats.cohorts[0]?.os ?? state.os);
      set({ stats, os, phase: 'ready' });
    } catch (error) {
      if (controller.signal.aborted) return;
      // Only the contract's "no statistics computed yet" is an empty state; any other 404 (a
      // path or proxy that does not reach the API) is a failure.
      const status = error instanceof StatsSourceError ? error.status : null;
      const none = status === 404 && error instanceof StatsSourceError && error.code === 'no-stats';
      if (status === 401 && live) {
        // A refused token is not kept: a reload would only send it again.
        const refused = live.hasToken;
        if (refused) forgetToken();
        set({ phase: 'auth', tokenRefused: refused });
      } else if (error instanceof StatsSourceError && error.code === RELAY_UNAUTHORIZED)
        set({ phase: 'relayToken' });
      else set({ phase: none ? 'empty' : 'error' });
    }
  };

  // Each choice changes the page first, then the address bar records it.
  const actions = {
    onLocale: (locale: Locale) => {
      set({ i18n: i18n(locale) });
      env.history?.replaceState(null, '', urlWith('lang', locale));
    },
    onOs: (os: OsFamily) => {
      set({ os });
      env.history?.replaceState(null, '', urlWith('os', os));
    },
    onSignal: (signal: SignalId) => set({ signal }),
    onAnomalyOs: (os: OsFamily | '') => {
      set({ anomalies: { ...state.anomalies, os, items: [], next: null } });
      void loadAnomalies(false);
    },
    onKind: (kind: AnomalyKind | '') => {
      set({ anomalies: { ...state.anomalies, kind, items: [], next: null } });
      void loadAnomalies(false);
    },
    onSeverity: (severity: Severity | '') => {
      set({ anomalies: { ...state.anomalies, severity, items: [], next: null } });
      void loadAnomalies(false);
    },
    onMore: () => void loadAnomalies(true),
    onToken: (token: string) => {
      if (!live) return;
      live.setToken(token);
      try {
        if (live.hasToken) env.storage?.setItem(TOKEN_KEY, token.trim());
        else env.storage?.removeItem(TOKEN_KEY);
      } catch {
        // kept in memory only
      }
      set({ phase: 'loading', tokenRefused: false });
      void loadStats();
      if (live.anomaliesShared) {
        set({ anomalies: { ...state.anomalies, items: [], next: null } });
        void loadAnomalies(false);
      }
    },
  };

  interface Region {
    readonly element: HTMLElement;
    readonly deps: (s: State) => readonly unknown[];
    readonly view: (s: State) => Child;
    last: readonly unknown[] | null;
  }
  const region = (deps: Region['deps'], view: Region['view']): Region => ({
    element: h('div', { class: 'region' }),
    deps,
    view,
    last: null,
  });
  const withCohort = (s: State, render: (stats: ReportStats) => Child): Child =>
    s.stats?.cohorts.some((c) => c.os === s.os) ? render(s.stats) : null;

  const header = region(
    (s) => [s.i18n],
    (s) => siteHeader(s.i18n),
  );
  // The registry version of the loaded statistics, once they are there.
  const footer = region(
    (s) => [s.i18n, s.stats?.registryVersion],
    (s) => siteFooter(s.i18n, s.stats?.registryVersion ?? REGISTRY_VERSION),
  );
  const panels: Region[] = [
    region(
      (s) => [s.i18n, s.stats, s.os, s.phase, s.tokenRefused],
      (s) => {
        const { t } = s.i18n;
        return [
          h('h1', null, t.common.product),
          sourceBanner(source, s.i18n),
          filtersBar(s.i18n, s.stats, s.os, actions.onOs),
          s.phase === 'error' ? h('p', { role: 'alert' }, t.common.error) : null,
          s.phase === 'relayToken' ? h('p', { role: 'alert' }, t.common.relayToken) : null,
          s.phase === 'auth' ? tokenForm(s.i18n, s.tokenRefused, actions.onToken) : null,
          h(
            'p',
            { class: 'loading', role: 'status' },
            s.phase === 'loading' ? t.common.loading : '',
          ),
        ];
      },
    ),
    region(
      (s) => [s.i18n, s.stats, s.os, s.phase],
      (s) => {
        const { t, f } = s.i18n;
        // No statistics yet, or no operating system with enough browsers: say so instead of
        // showing nothing.
        if (s.phase === 'empty')
          return overviewNotice(
            s.i18n,
            source.kind === 'snapshot' ? t.overview.snapshotNoStats : t.overview.noStats,
          );
        if (s.stats?.cohorts.length === 0)
          return overviewNotice(s.i18n, t.overview.noCohorts(f.number(s.stats.minCount)));
        return withCohort(s, (stats) => {
          const cohort = stats.cohorts.find((c) => c.os === s.os);
          return cohort ? overviewSection(s.i18n, stats, cohort) : null;
        });
      },
    ),
    region(
      (s) => [s.i18n, s.stats, s.os],
      (s) => withCohort(s, (stats) => signalsSection(s.i18n, stats, s.os)),
    ),
    region(
      (s) => [s.i18n, s.stats, s.os, s.signal],
      (s) =>
        withCohort(s, (stats) =>
          distributionSection(s.i18n, stats, s.os, s.signal, actions.onSignal),
        ),
    ),
    region(
      (s) => [s.i18n, s.stats, s.os],
      (s) => withCohort(s, (stats) => rulesSection(s.i18n, stats, s.os)),
    ),
    region(
      (s) => [s.i18n, s.anomalies],
      (s) => anomaliesSection(s.i18n, s.anomalies, actions),
    ),
  ];
  const main = h(
    'main',
    { id: 'main', tabindex: '-1' },
    panels.map((r) => r.element),
  );
  replaceChildren(root, header.element, main, footer.element);
  const regions = [header, ...panels, footer];

  function tokenForm({ t }: I18n, refused: boolean, onToken: (token: string) => void): HTMLElement {
    const input = h('input', {
      id: 'api-token',
      type: 'password',
      autocomplete: 'off',
      spellcheck: 'false',
      required: true,
      'aria-describedby': 'api-token-help',
    }) as HTMLInputElement;
    return h(
      'form',
      {
        class: 'token-form',
        onsubmit: (event: Event) => {
          event.preventDefault();
          onToken(input.value);
        },
      },
      h('p', { role: 'alert' }, refused ? t.token.refused : t.token.needed),
      h('label', { for: 'api-token' }, t.token.label),
      input,
      h('p', { id: 'api-token-help', class: 'muted' }, t.token.help),
      h('button', { type: 'submit' }, t.token.submit),
    );
  }

  function siteHeader({ t, locale }: I18n): HTMLElement {
    return h(
      'header',
      { class: 'site-header' },
      h('a', { class: 'skip-link', href: '#main' }, t.common.skip),
      h(
        'div',
        { class: 'site-header-inner' },
        h(
          'p',
          { class: 'brand' },
          h('span', { class: 'brand-name' }, t.common.brand),
          ` · ${t.common.product}`,
        ),
        h(
          'nav',
          { class: 'lang-nav', 'aria-label': t.common.languageNav },
          h(
            'ul',
            null,
            LOCALES.map((code) =>
              h(
                'li',
                null,
                h(
                  'a',
                  {
                    href: urlWith('lang', code),
                    hreflang: code,
                    lang: code,
                    'aria-current': code === locale ? 'true' : null,
                    onclick: (event: Event) => {
                      event.preventDefault();
                      actions.onLocale(code);
                    },
                  },
                  LOCALE_NAMES[code],
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }

  function siteFooter({ t }: I18n, registryVersion: string): HTMLElement {
    return h(
      'footer',
      { class: 'site-footer' },
      h(
        'div',
        { class: 'site-footer-inner' },
        h(
          'p',
          null,
          t.footer.license,
          ' ',
          h('a', { href: config.sourceUrl, rel: 'noopener noreferrer' }, t.footer.repository),
        ),
        h('p', { class: 'muted' }, t.footer.registry(registryVersion)),
        h('p', { class: 'muted' }, t.footer.noThirdParty),
      ),
    );
  }

  let lastI18n: I18n | null = null;
  function set(patch: Partial<State>): void {
    state = { ...state, ...patch };
    if (state.i18n !== lastI18n) {
      lastI18n = state.i18n;
      document.documentElement.lang = state.i18n.locale;
      document.title = state.i18n.t.meta.title;
    }
    for (const r of regions) {
      const deps = r.deps(state);
      if (r.last && deps.length === r.last.length && deps.every((d, i) => d === r.last?.[i]))
        continue;
      r.last = deps;
      replaceChildren(r.element, r.view(state));
    }
  }

  set({});
  const ready = Promise.all([loadStats(), loadAnomalies(false)]).then(() => undefined);

  return {
    ready,
    state: () => state,
    destroy: () => {
      controller.abort();
      anomalyController.abort();
    },
  };
}
