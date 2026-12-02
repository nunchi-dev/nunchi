import { REGISTRY_VERSION, type SignalId } from '@nunchi/sdk';
import type { DashboardConfig } from './config.js';
import type { AnomalyKind, OsFamily, ReportStats, Severity } from './data/model.js';
import { LiveStatsSource, SampleStatsSource, type StatsDataSource } from './data/source.js';
import { detectLocale, type I18n, i18n, LOCALE_NAMES, LOCALES, type Locale } from './i18n/index.js';
import { type Child, h, replaceChildren } from './ui/dom.js';
import {
  type AnomalyState,
  anomaliesSection,
  distributionSection,
  filtersBar,
  overviewSection,
  rulesSection,
  signalsSection,
} from './ui/views.js';

export function createSource(config: DashboardConfig): StatsDataSource {
  return config.apiBase ? new LiveStatsSource(config.apiBase) : new SampleStatsSource();
}

export interface DashboardEnv {
  readonly location: Pick<Location, 'search' | 'pathname'>;
  readonly languages: readonly string[];
  readonly history?: Pick<History, 'replaceState'>;
  readonly createSource?: (config: DashboardConfig) => StatsDataSource;
}

interface State {
  readonly i18n: I18n;
  readonly os: OsFamily;
  readonly stats: ReportStats | null;
  readonly phase: 'loading' | 'ready' | 'error';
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
  const source = (env.createSource ?? createSource)(config);
  const controller = new AbortController();
  let anomalyController = new AbortController();
  let state: State = {
    i18n: i18n(detectLocale(env.location.search, env.languages)),
    os: (params.get('os') as OsFamily | null) ?? 'windows',
    stats: null,
    phase: 'loading',
    signal: 'render.fonts',
    anomalies: { kind: '', severity: '', items: [], next: null, phase: 'loading' },
  };

  const urlWith = (key: string, value: string) => {
    const next = new URLSearchParams(env.location.search);
    next.set(key, value);
    return `${env.location.pathname}?${next.toString()}`;
  };

  const loadAnomalies = async (append: boolean) => {
    anomalyController.abort();
    anomalyController = new AbortController();
    const signal = anomalyController.signal;
    const { kind, severity, next, items } = state.anomalies;
    set({ anomalies: { ...state.anomalies, phase: 'loading' } });
    try {
      const page = await source.loadAnomalies(
        {
          os: state.os,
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
    } catch {
      if (!signal.aborted) set({ anomalies: { ...state.anomalies, phase: 'error' } });
    }
  };

  const actions = {
    onLocale: (locale: Locale) => {
      env.history?.replaceState(null, '', urlWith('lang', locale));
      set({ i18n: i18n(locale) });
    },
    onOs: (os: OsFamily) => {
      env.history?.replaceState(null, '', urlWith('os', os));
      set({ os, anomalies: { ...state.anomalies, items: [], next: null } });
      void loadAnomalies(false);
    },
    onSignal: (signal: SignalId) => set({ signal }),
    onKind: (kind: AnomalyKind | '') => {
      set({ anomalies: { ...state.anomalies, kind, items: [], next: null } });
      void loadAnomalies(false);
    },
    onSeverity: (severity: Severity | '') => {
      set({ anomalies: { ...state.anomalies, severity, items: [], next: null } });
      void loadAnomalies(false);
    },
    onMore: () => void loadAnomalies(true),
  };

  const header = h('div');
  const main = h('main', { id: 'main', tabindex: '-1' });
  const footer = h('div');
  replaceChildren(root, header, main, footer);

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
  const regions: Region[] = [
    region(
      (s) => [s.i18n, s.stats, s.os, s.phase],
      (s) => {
        const { t } = s.i18n;
        return [
          h('h1', null, t.common.product),
          source.kind === 'sample'
            ? h('p', { class: 'sample-banner' }, t.common.sampleBanner)
            : null,
          filtersBar(s.i18n, s.stats, s.os, actions.onOs),
          s.phase === 'error' ? h('p', { role: 'alert' }, t.common.error) : null,
          h(
            'p',
            { class: 'loading', role: 'status' },
            s.phase === 'loading' ? t.common.loading : '',
          ),
        ];
      },
    ),
    region(
      (s) => [s.i18n, s.stats, s.os],
      (s) =>
        withCohort(s, (stats) => {
          const cohort = stats.cohorts.find((c) => c.os === s.os);
          return cohort ? overviewSection(s.i18n, stats, cohort) : null;
        }),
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
      (s) => [s.i18n, s.stats, s.os, s.anomalies],
      (s) => withCohort(s, () => anomaliesSection(s.i18n, s.anomalies, actions)),
    ),
  ];
  replaceChildren(
    main,
    regions.map((r) => r.element),
  );

  function chrome(s: State): void {
    const { t, locale } = s.i18n;
    replaceChildren(
      header,
      h(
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
      ),
    );
    replaceChildren(
      footer,
      h(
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
          h(
            'p',
            { class: 'muted' },
            t.footer.registry(s.stats?.registryVersion ?? REGISTRY_VERSION),
          ),
          h('p', { class: 'muted' }, t.footer.noThirdParty),
        ),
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
      chrome(state);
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
  const ready = (async () => {
    try {
      const stats = await source.loadStats(controller.signal);
      const os = stats.cohorts.some((c) => c.os === state.os)
        ? state.os
        : (stats.cohorts[0]?.os ?? 'windows');
      set({ stats, os, phase: 'ready' });
      await loadAnomalies(false);
    } catch {
      if (!controller.signal.aborted) set({ phase: 'error' });
    }
  })();

  return {
    ready,
    state: () => state,
    destroy: () => {
      controller.abort();
      anomalyController.abort();
    },
  };
}
