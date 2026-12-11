import { type ReplicaRun, summarizeFrame } from '../audio/silent-replica.js';
import type { I18n } from '../i18n/index.js';
import { badge, hashValue, section } from './components.js';
import { h } from './dom.js';
import { spectrumChart } from './spectrum.js';

export const REPLICA_RUNS = 3;

export interface ResearchState {
  readonly consent: boolean;
  readonly phase: 'idle' | 'running' | 'done' | 'error';
  /** Index of the run in progress. */
  readonly current: number;
  readonly runs: readonly ReplicaRun[];
  readonly error: string | null;
}

export const INITIAL_RESEARCH: ResearchState = {
  consent: false,
  phase: 'idle',
  current: 0,
  runs: [],
  error: null,
};

export interface ResearchActions {
  readonly onConsent: (checked: boolean) => void;
  readonly onRun: () => void;
}

export interface ResearchEnv {
  readonly supported: boolean;
  readonly firefox: boolean;
}

const SOURCES = [
  ['Tom Ritter', 'https://ritter.vg/blog-webaudio_alibaba.html'],
  [
    'Matt Callaghan',
    'https://blog.laserphile.com/2026/08/aliexpress-webpage-keeping-multipoint.html',
  ],
] as const;

/**
 * What the runs say together. Only runs that produced a frame have a value: a run that timed out is
 * not a value, and agreement or disagreement needs at least two values.
 */
export function agreement(i18n: I18n, runs: readonly ReplicaRun[]): string {
  const { t, f } = i18n;
  const ta = t.ali;
  const values = runs.flatMap((run) => (run.hash ? [run.hash] : []));
  const total = f.number(runs.length);
  if (values.length === 0) return ta.noValue;
  if (values.length === 1) return ta.oneValue(total);
  const same = new Set(values).size === 1;
  if (values.length === runs.length) return same ? ta.agree : ta.disagree;
  return `${ta.someValues(f.number(values.length), total)} ${same ? ta.agreeSome : ta.disagree}`;
}

/** What the failed run's alert says; null while no run has failed. */
export function researchAlert({ t }: I18n, state: ResearchState): string | null {
  return state.phase === 'error' && state.error ? t.ali.failed(state.error) : null;
}

/** The table and chart of the runs; nothing before the first. */
export function researchResults(i18n: I18n, runs: readonly ReplicaRun[]): Node {
  return runs.length > 0 ? results(i18n, runs) : document.createDocumentFragment();
}

function results(i18n: I18n, runs: readonly ReplicaRun[]): HTMLElement {
  const { t, f } = i18n;
  const ta = t.ali;
  const last = runs[runs.length - 1];
  const summary = last?.bins && summarizeFrame(last.bins, last.sampleRate, last.fftSize);
  return h(
    'div',
    { class: 'research-results' },
    h(
      'div',
      { class: 'table-wrap', role: 'region', 'aria-label': ta.colHash, tabindex: '0' },
      h(
        'table',
        { class: 'data-table' },
        h(
          'thead',
          null,
          h(
            'tr',
            null,
            h('th', { scope: 'col' }, ta.colRun),
            h('th', { scope: 'col' }, ta.colHash),
            h('th', { scope: 'col', class: 'num' }, ta.colTime),
            h('th', { scope: 'col', class: 'num' }, ta.colRate),
            h('th', { scope: 'col' }, ta.colState),
          ),
        ),
        h(
          'tbody',
          null,
          runs.map((run, i) =>
            h(
              'tr',
              null,
              h('th', { scope: 'row' }, f.number(i + 1)),
              h('td', null, run.hash ? hashValue(run.hash) : ta.timedOut),
              h(
                'td',
                { class: 'num' },
                run.firstFrameMs === null ? '—' : t.common.ms(f.number(run.firstFrameMs, 0)),
              ),
              h('td', { class: 'num' }, `${f.number(run.sampleRate)} Hz`),
              h(
                'td',
                null,
                run.finalState === 'closed'
                  ? badge(ta.closed, 'good', '✓')
                  : badge(ta.notClosed, 'critical', '!'),
              ),
            ),
          ),
        ),
      ),
    ),
    h('p', null, agreement(i18n, runs)),
    last
      ? h(
          'p',
          { class: 'muted' },
          ta.latency(
            last.baseLatency === null ? '—' : f.number(last.baseLatency, 4),
            last.initialState,
          ),
        )
      : null,
    last?.bins && summary
      ? [
          spectrumChart(
            i18n,
            last.bins,
            last.sampleRate,
            last.fftSize,
            ta.chartSummary(
              f.number(last.bins.length),
              f.number(summary.peakHz, 0),
              f.number(summary.minDb, 1),
              f.number(summary.maxDb, 1),
            ),
          ),
          h(
            'details',
            { class: 'raw' },
            h('summary', null, ta.raw),
            h(
              'pre',
              { class: 'raw-json', tabindex: '0' },
              h('code', { translate: 'no' }, Array.from(last.bins, (v) => String(v)).join('\n')),
            ),
          ),
        ]
      : null,
  );
}

/** The consent box, the button and what the run is doing. */
export function researchControls(
  i18n: I18n,
  state: ResearchState,
  env: ResearchEnv,
  actions: ResearchActions,
): Node {
  const { t, f } = i18n;
  const ta = t.ali;
  const running = state.phase === 'running';
  const canRun = env.supported && state.consent && !running;
  const controls = document.createDocumentFragment();
  controls.append(
    env.supported
      ? h(
          'div',
          { class: 'consent-box' },
          h(
            'div',
            { class: 'check' },
            h('input', {
              type: 'checkbox',
              id: 'research-consent',
              checked: state.consent,
              disabled: running,
              onchange: (event: Event) =>
                actions.onConsent((event.target as HTMLInputElement).checked),
            }),
            h('label', { for: 'research-consent' }, ta.consent),
          ),
          h(
            'button',
            {
              type: 'button',
              id: 'research-run',
              disabled: !canRun,
              'aria-describedby': state.consent ? null : 'research-hint',
              onclick: actions.onRun,
            },
            running
              ? ta.running(f.number(state.current + 1), f.number(REPLICA_RUNS))
              : ta.run(f.number(REPLICA_RUNS)),
          ),
          state.consent ? null : h('p', { id: 'research-hint', class: 'muted' }, ta.needsConsent),
          h('p', { class: 'muted' }, ta.local),
        )
      : h('p', { class: 'missing' }, ta.unsupported),
    h(
      'p',
      { class: 'status', role: 'status' },
      running ? ta.running(f.number(state.current + 1), f.number(REPLICA_RUNS)) : '',
    ),
  );
  return controls;
}

/** The section around its parts: the controls, the failure alert and the results. */
export function researchSection(i18n: I18n, env: ResearchEnv, parts: readonly Node[]): HTMLElement {
  const { t } = i18n;
  const ta = t.ali;
  return section(
    {
      id: 'research',
      title: ta.title,
      lede: ta.lede,
      headerExtra: h('p', { class: 'tier' }, badge(ta.tier, 'warning')),
    },
    h(
      'p',
      { class: 'sources' },
      `${ta.sources}: `,
      SOURCES.map(([name, url], i) => [
        i > 0 ? ', ' : '',
        h('a', { href: url, rel: 'noopener noreferrer' }, name),
      ]),
    ),
    h(
      'p',
      { class: env.firefox ? 'note note-strong' : 'note' },
      ta.firefox,
      env.firefox ? [' ', h('strong', null, ta.youAreOnFirefox)] : null,
    ),
    parts,
  );
}
