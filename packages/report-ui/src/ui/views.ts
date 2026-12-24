import type { SignalId } from '@nunchi/sdk';
import {
  type Anomaly,
  type AnomalyKind,
  type CohortStats,
  collisionBits,
  OS_FAMILIES,
  type OsFamily,
  type ParamValue,
  pairCount,
  type ReportStats,
  type Severity,
  type SignalOsStats,
  simpsonOneIn,
} from '../data/model.js';
import type { I18n } from '../i18n/index.js';
import { type Child, h, withStyle } from './dom.js';

// Dashboard sections. Charts are ranked horizontal bars built from HTML, every bar carries its
// value as text, and the full numbers are available as tables, so nothing depends on colour,
// hover or a canvas.

export function signalName({ t }: I18n, id: SignalId): string {
  return t.signalNames[id] ?? id;
}

function section(
  id: string,
  title: string,
  lede: string | null,
  ...children: Child[]
): HTMLElement {
  return h(
    'section',
    { class: 'panel', id, 'aria-labelledby': `${id}-title` },
    h('h2', { id: `${id}-title` }, title),
    lede ? h('p', { class: 'lede' }, lede) : null,
    children,
  );
}

interface Bar {
  readonly label: Child;
  readonly fraction: number;
  readonly value: Child;
  readonly muted?: boolean;
}

/** Ranked horizontal bars; the bars are decoration next to the text values. */
function barList(caption: Child, bars: readonly Bar[], className = ''): HTMLElement {
  return h(
    'figure',
    { class: `bars ${className}`.trim() },
    h('figcaption', null, caption),
    h(
      'ol',
      null,
      bars.map((bar) =>
        h(
          'li',
          null,
          h('span', { class: 'bar-label' }, bar.label),
          withStyle(
            h(
              'span',
              { class: 'bar-track', 'aria-hidden': 'true' },
              h('span', { class: bar.muted ? 'bar bar-muted' : 'bar' }),
            ),
            { '--value': `${Math.max(0, Math.min(1, bar.fraction)) * 100}%` },
          ),
          h('span', { class: 'bar-value' }, bar.value),
        ),
      ),
    ),
  );
}

function bySignal(stats: ReportStats, os: OsFamily): { signal: SignalId; s: SignalOsStats }[] {
  return stats.signals.flatMap((entry) => {
    const s = entry.byOs.find((b) => b.os === os);
    return s ? [{ signal: entry.signal, s }] : [];
  });
}

export function filtersBar(
  i18n: I18n,
  stats: ReportStats | null,
  os: OsFamily,
  onOs: (os: OsFamily) => void,
): HTMLElement {
  const { t, f } = i18n;
  return h(
    'section',
    { class: 'filters', 'aria-label': t.filters.title },
    h(
      'p',
      { class: 'filter' },
      h('label', { for: 'filter-os' }, t.filters.os),
      h(
        'select',
        {
          id: 'filter-os',
          disabled: !stats || stats.cohorts.length === 0,
          onchange: (e: Event) => onOs((e.target as HTMLSelectElement).value as OsFamily),
        },
        (stats?.cohorts ?? []).map((c) =>
          h(
            'option',
            { value: c.os, selected: c.os === os },
            `${t.os[c.os]} (${f.number(c.sampleSize)})`,
          ),
        ),
      ),
    ),
    stats
      ? h(
          'p',
          { class: 'dataset' },
          t.filters.dataset(
            stats.dataset.label,
            f.date(stats.window.from),
            f.date(stats.window.to),
            f.number(stats.window.days),
          ),
          ' ',
          h(
            'span',
            { class: 'muted' },
            `${t.filters.unit} ${t.filters.minCount(f.number(stats.minCount))}`,
          ),
        )
      : null,
  );
}

/**
 * "Two random browsers match", from a Simpson index: one in N pairs, with two decimals below ten
 * (one in 1.23 pairs is not one in 1). An index of 0 says how many pairs were compared and that
 * none matched, never one in infinitely many.
 */
export function pairOdds(i18n: I18n, simpson: number, sampleSize: number): string {
  const { t, f } = i18n;
  const oneIn = simpsonOneIn(simpson);
  if (oneIn === null) return t.overview.noPair(f.number(pairCount(sampleSize)));
  return t.overview.oneInPairs(f.number(oneIn, oneIn < 10 ? 2 : 0));
}

/**
 * In place of the cohort panels when there are no figures to show: no statistics computed yet, or
 * no operating system with `minCount` browsers.
 */
export function overviewNotice(i18n: I18n, text: string): HTMLElement {
  return section('overview', i18n.t.overview.title, null, h('p', { class: 'note' }, text));
}

function tile(label: string, value: string, id: string): HTMLElement {
  return h(
    'div',
    { class: 'tile', role: 'group', 'aria-labelledby': `${id}-label` },
    h('p', { class: 'tile-label', id: `${id}-label` }, label),
    h('p', { class: 'tile-value' }, value),
  );
}

export function overviewSection(i18n: I18n, stats: ReportStats, cohort: CohortStats): HTMLElement {
  const { t, f } = i18n;
  const to = t.overview;
  return section(
    'overview',
    to.title,
    null,
    h(
      'div',
      { class: 'tiles' },
      tile(to.browsers, f.number(cohort.sampleSize), 'tile-browsers'),
      tile(to.unique, f.percent(cohort.shareUnique), 'tile-unique'),
      tile(to.pair, pairOdds(i18n, cohort.simpson, cohort.sampleSize), 'tile-pair'),
      tile(to.entropy, to.bits(f.number(cohort.entropyBits, 1)), 'tile-entropy'),
    ),
    h('p', { class: 'note' }, to.caveat),
    h('p', { class: 'muted' }, to.fingerprint(stats.fingerprint.id, stats.fingerprint.algorithm)),
  );
}

export function signalsSection(i18n: I18n, stats: ReportStats, os: OsFamily): HTMLElement {
  const { t, f } = i18n;
  const ts = t.signals;
  // Signals outside the fingerprint have no SMR; they go last and stay out of the SMR chart.
  const rows = bySignal(stats, os).sort((a, b) => (b.s.smr ?? -1) - (a.s.smr ?? -1));
  const withSmr = rows.flatMap((r) => (r.s.smr === null ? [] : [{ ...r, smr: r.s.smr }]));
  const maxSmr = Math.max(0.0001, ...withSmr.map((r) => r.smr));
  const maxBits = Math.max(1, ...rows.map((r) => collisionBits(r.s.simpson, r.s.sampleSize)));
  return section(
    'signals',
    ts.title,
    ts.lede,
    h('p', { class: 'muted' }, ts.sortedBy),
    h(
      'div',
      { class: 'small-multiples' },
      barList(
        [
          h('span', { class: 'caption-title' }, ts.smr),
          h('span', { class: 'caption-text' }, ts.smrHelp),
        ],
        withSmr.map(({ signal, smr }) => ({
          label: signalName(i18n, signal),
          fraction: smr / maxSmr,
          value: f.percent(smr),
        })),
      ),
      barList(
        [
          h('span', { class: 'caption-title' }, ts.simpson),
          h('span', { class: 'caption-text' }, ts.simpsonHelp),
        ],
        rows.map(({ signal, s }) => ({
          label: signalName(i18n, signal),
          fraction: collisionBits(s.simpson, s.sampleSize) / maxBits,
          value: pairOdds(i18n, s.simpson, s.sampleSize),
        })),
      ),
    ),
    h(
      'details',
      { class: 'table-view' },
      h('summary', null, ts.table),
      h(
        'div',
        { class: 'table-wrap', role: 'region', 'aria-label': ts.tableLabel, tabindex: '0' },
        h(
          'table',
          { class: 'data-table' },
          h(
            'thead',
            null,
            h(
              'tr',
              null,
              [
                ts.colSignal,
                ts.colSmr,
                ts.colSimpson,
                ts.colEntropy,
                ts.colDistinct,
                ts.colUnique,
                ts.colSuccess,
              ].map((label, i) => h('th', { scope: 'col', class: i > 0 ? 'num' : null }, label)),
            ),
          ),
          h(
            'tbody',
            null,
            rows.map(({ signal, s }) =>
              h(
                'tr',
                null,
                h(
                  'th',
                  { scope: 'row' },
                  signalName(i18n, signal),
                  h('br'),
                  h('code', null, signal),
                ),
                h(
                  'td',
                  { class: 'num' },
                  s.smr === null ? ts.outsideFingerprint : f.percent(s.smr),
                ),
                h('td', { class: 'num' }, pairOdds(i18n, s.simpson, s.sampleSize)),
                h('td', { class: 'num' }, t.overview.bits(f.number(s.entropyBits, 1))),
                h('td', { class: 'num' }, f.number(s.distinctValues)),
                h('td', { class: 'num' }, f.percent(s.shareUnique)),
                h('td', { class: 'num' }, f.percent(s.successRate)),
              ),
            ),
          ),
        ),
      ),
    ),
  );
}

export function distributionSection(
  i18n: I18n,
  stats: ReportStats,
  os: OsFamily,
  signal: SignalId,
  onSignal: (signal: SignalId) => void,
): HTMLElement {
  const { t, f } = i18n;
  const td = t.distribution;
  const rows = bySignal(stats, os);
  const current = rows.find((r) => r.signal === signal) ?? rows[0];
  const s = current?.s;
  const bars: Bar[] = s
    ? [
        ...s.topValues.map((v) => ({
          label: h('code', { title: v.label }, v.label),
          fraction: v.count / s.sampleSize,
          value: `${f.number(v.count)} · ${f.percent(v.count / s.sampleSize)}`,
        })),
        ...(s.otherCount > 0
          ? [
              {
                label: td.other,
                fraction: s.otherCount / s.sampleSize,
                value: `${f.number(s.otherCount)} · ${f.percent(s.otherCount / s.sampleSize)}`,
                muted: true,
              },
            ]
          : []),
      ]
    : [];
  return section(
    'distribution',
    td.title,
    null,
    h(
      'p',
      { class: 'filter' },
      h('label', { for: 'distribution-signal' }, td.signal),
      h(
        'select',
        {
          id: 'distribution-signal',
          onchange: (e: Event) => onSignal((e.target as HTMLSelectElement).value as SignalId),
        },
        rows.map((r) =>
          h(
            'option',
            { value: r.signal, selected: r.signal === current?.signal },
            signalName(i18n, r.signal),
          ),
        ),
      ),
    ),
    s && current
      ? barList(
          [
            h(
              'span',
              { class: 'caption-title' },
              td.caption(signalName(i18n, current.signal), t.os[os], f.number(s.sampleSize)),
            ),
            h('span', { class: 'caption-text' }, td.distinct(f.number(s.distinctValues))),
          ],
          bars,
          'bars-values',
        )
      : null,
    s && s.topValues.length === 0 ? h('p', { class: 'muted' }, td.none) : null,
  );
}

const SEVERITY_ICON: Record<Severity, string> = { info: '·', low: '○', medium: '◐', high: '●' };

export function severityBadge({ t }: I18n, severity: Severity): HTMLElement {
  return h(
    'span',
    { class: `badge badge-${severity}` },
    h('span', { class: 'badge-icon', 'aria-hidden': 'true' }, SEVERITY_ICON[severity]),
    t.severity[severity],
  );
}

export function rulesSection(i18n: I18n, stats: ReportStats, os: OsFamily): HTMLElement {
  const { t, f } = i18n;
  const rows = stats.rules
    .flatMap((rule) => {
      const entry = rule.byOs.find((b) => b.os === os);
      // The rate's denominator is the units where the rule was evaluated, not the whole cohort.
      return entry && entry.evaluated > 0
        ? [
            {
              rule,
              rate: entry.hits / entry.evaluated,
              hits: entry.hits,
              evaluated: entry.evaluated,
            },
          ]
        : [];
    })
    .sort((a, b) => b.rate - a.rate);
  const maxRate = Math.max(0.0001, ...rows.map((r) => r.rate));
  return section(
    'rules',
    t.rules.title,
    t.rules.lede,
    barList(
      h('span', { class: 'caption-title' }, t.os[os]),
      rows.map(({ rule, rate, hits, evaluated }) => ({
        label: [h('code', null, rule.ruleId), ' ', severityBadge(i18n, rule.severity)],
        fraction: rate / maxRate,
        value: t.rules.hits(f.number(hits), f.number(evaluated), f.percent(rate, 2)),
      })),
      'bars-rules',
    ),
  );
}

export interface AnomalyState {
  /** The list's own filter: every operating system by default, also those below `minCount`. */
  readonly os: OsFamily | '';
  readonly kind: AnomalyKind | '';
  readonly severity: Severity | '';
  readonly items: readonly Anomaly[];
  readonly next: string | null;
  /**
   * unshared: the API is on another origin, which the server lists no anomalies to. relayToken:
   * the dev relay has no token that the listener takes for the list.
   */
  readonly phase: 'loading' | 'ready' | 'error' | 'unshared' | 'relayToken';
}

export interface AnomalyActions {
  readonly onAnomalyOs: (os: OsFamily | '') => void;
  readonly onKind: (kind: AnomalyKind | '') => void;
  readonly onSeverity: (severity: Severity | '') => void;
  readonly onMore: () => void;
}

/** A rule parameter as the rule engine gave it; the page shows it as text, never as markup. */
function paramText(value: ParamValue): string {
  if (Array.isArray(value)) return value.join(', ');
  return value === null ? 'null' : String(value);
}

function params(values: Anomaly['params']): HTMLElement | null {
  const entries = Object.entries(values);
  if (entries.length === 0) return null;
  return h(
    'dl',
    { class: 'params' },
    entries.map(([key, value]) =>
      h(
        'div',
        null,
        h('dt', null, h('code', null, key)),
        h('dd', null, h('code', null, paramText(value))),
      ),
    ),
  );
}

export function anomaliesSection(
  i18n: I18n,
  state: AnomalyState,
  actions: AnomalyActions,
): HTMLElement {
  const { t, f } = i18n;
  const ta = t.anomalies;
  if (state.phase === 'unshared' || state.phase === 'relayToken')
    return section(
      'anomalies',
      ta.title,
      ta.lede,
      h(
        'p',
        state.phase === 'unshared' ? { class: 'note' } : { role: 'alert' },
        state.phase === 'unshared' ? ta.unshared : ta.relayToken,
      ),
    );
  const select = (
    id: string,
    label: string,
    value: string,
    options: readonly [string, string][],
    onChange: (value: string) => void,
  ) =>
    h(
      'p',
      { class: 'filter' },
      h('label', { for: id }, label),
      h(
        'select',
        { id, onchange: (e: Event) => onChange((e.target as HTMLSelectElement).value) },
        [['', ta.all] as const, ...options].map(([v, text]) =>
          h('option', { value: v, selected: v === value }, text),
        ),
      ),
    );
  return section(
    'anomalies',
    ta.title,
    ta.lede,
    h(
      'div',
      { class: 'filter-row' },
      select(
        'anomaly-os',
        ta.os,
        state.os,
        OS_FAMILIES.map((os) => [os, t.os[os]]),
        (v) => actions.onAnomalyOs(v as OsFamily | ''),
      ),
      select('anomaly-kind', ta.kind, state.kind, Object.entries(t.kinds), (v) =>
        actions.onKind(v as AnomalyKind | ''),
      ),
      select('anomaly-severity', ta.severity, state.severity, Object.entries(t.severity), (v) =>
        actions.onSeverity(v as Severity | ''),
      ),
    ),
    state.phase === 'error'
      ? h('p', { role: 'alert' }, ta.error)
      : state.items.length === 0 && state.phase === 'ready'
        ? h('p', { class: 'muted' }, ta.none)
        : h(
            'div',
            {
              id: 'anomalies-table',
              class: 'table-wrap',
              role: 'region',
              'aria-label': ta.tableLabel,
              tabindex: '0',
            },
            h(
              'table',
              {
                class: 'data-table anomalies',
                'aria-busy': state.phase === 'loading' ? 'true' : null,
              },
              h(
                'thead',
                null,
                h(
                  'tr',
                  null,
                  [
                    ta.colTime,
                    ta.colSession,
                    ta.colOs,
                    ta.colBrowser,
                    ta.colKind,
                    ta.colSeverity,
                    ta.colRule,
                    ta.colEvidence,
                  ].map((label) => h('th', { scope: 'col' }, label)),
                ),
              ),
              h(
                'tbody',
                null,
                state.items.map((a) =>
                  h(
                    'tr',
                    null,
                    h(
                      'td',
                      { class: 'nowrap' },
                      h('time', { datetime: a.observedAt }, f.dateTime(a.observedAt)),
                    ),
                    h('td', { class: 'nowrap' }, h('code', null, a.sessionId)),
                    h('td', null, t.os[a.os]),
                    h('td', null, a.browser),
                    h('td', { class: 'keep' }, t.kinds[a.kind]),
                    h('td', null, severityBadge(i18n, a.severity)),
                    h(
                      'td',
                      { class: 'nowrap' },
                      h('code', null, a.ruleId),
                      h('br'),
                      h('code', { class: 'finding' }, a.finding),
                    ),
                    h(
                      'td',
                      null,
                      h('span', { lang: 'en' }, a.summary),
                      params(a.params) ?? h('br'),
                      h(
                        'span',
                        { class: 'signals' },
                        a.signals.map((s, i) => [i > 0 ? ', ' : '', h('code', null, s)]),
                      ),
                    ),
                  ),
                ),
              ),
            ),
          ),
    h(
      'p',
      { class: 'more' },
      h(
        'span',
        { class: 'muted', role: 'status' },
        state.items.length > 0 ? ta.shown(f.number(state.items.length)) : '',
      ),
      state.next
        ? h(
            'button',
            {
              type: 'button',
              id: 'anomalies-more',
              onclick: actions.onMore,
              disabled: state.phase === 'loading',
            },
            ta.more,
          )
        : null,
    ),
  );
}
