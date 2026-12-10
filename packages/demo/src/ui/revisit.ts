import {
  REVISIT_LAYERS,
  type RevisitOutcome,
  type RevisitResult,
  type RevisitTest,
} from '../data/model.js';
import type { I18n } from '../i18n/index.js';
import { badge, section, signalName, type Tone, withStyle, yesNo } from './components.js';
import { h } from './dom.js';

export type RevisitStart =
  | { readonly phase: 'idle' }
  | { readonly phase: 'starting' }
  | {
      readonly phase: 'ready';
      readonly test: RevisitTest;
      readonly url: string;
      readonly status: string;
    }
  | { readonly phase: 'error'; readonly code: 'not-ready' | 'failed' };

export type RevisitCheck =
  | { readonly phase: 'none' }
  | { readonly phase: 'loading' }
  | { readonly phase: 'done'; readonly result: RevisitResult }
  | { readonly phase: 'error'; readonly code: 'expired' | 'not-found' | 'not-ready' | 'failed' };

export interface RevisitActions {
  readonly onStart: () => void;
  readonly onCopy: () => void;
  /**
   * Takes the link off the page. The server keeps the test until it expires, a new test replaces
   * it, or the visitor deletes their results: there is no way to end one test alone.
   */
  readonly onHide: () => void;
}

const OUTCOME_STYLE: Record<RevisitOutcome, { tone: Tone; icon: string }> = {
  'same-visitor': { tone: 'critical', icon: '●' },
  'probable-link': { tone: 'warning', icon: '◐' },
  'new-visitor': { tone: 'good', icon: '○' },
};

function result(i18n: I18n, r: RevisitResult): HTMLElement {
  const { t, f } = i18n;
  const tr = t.revisit;
  const style = OUTCOME_STYLE[r.outcome];
  const changed = r.changed;
  return h(
    'div',
    null,
    h('p', { class: 'revisit-outcome' }, badge(tr.outcome[r.outcome], style.tone, style.icon)),
    h('p', null, tr.outcomeExplain[r.outcome], ' ', tr.elapsed(f.number(r.elapsedSeconds, 0))),
    h(
      'dl',
      { class: 'facts revisit-layers' },
      REVISIT_LAYERS.map((layer) =>
        h(
          'div',
          { class: 'fact' },
          h('dt', null, tr.layer[layer]),
          h('dd', null, tr.match[r.layers[layer]]),
        ),
      ),
    ),
    // A later, score-based comparison also reports where the visit fell between the thresholds.
    r.score !== null && r.thresholds
      ? [
          withStyle(
            h(
              'div',
              { class: 'score-meter', 'aria-hidden': 'true' },
              h('span', { class: 'score-fill' }),
              h('span', { class: 'score-tick score-low' }),
              h('span', { class: 'score-tick score-high' }),
            ),
            {
              '--score': `${(r.score * 100).toFixed(1)}%`,
              '--low': `${(r.thresholds.low * 100).toFixed(1)}%`,
              '--high': `${(r.thresholds.high * 100).toFixed(1)}%`,
            },
          ),
          h(
            'p',
            null,
            tr.score(f.number(r.score), f.number(r.thresholds.high), f.number(r.thresholds.low)),
          ),
        ]
      : null,
    h('h3', null, tr.changedTitle),
    h(
      'dl',
      { class: 'facts' },
      (
        [
          [tr.changed.ip, changed.ip],
          [tr.changed.ipPrefix, changed.ipPrefix],
          [tr.changed.storageCleared, changed.storageCleared],
          [tr.changed.privateMode, changed.privateMode],
          [tr.changed.userAgent, changed.userAgent],
        ] as const
      ).map(([label, value]) =>
        h('div', { class: 'fact' }, h('dt', null, label), h('dd', null, yesNo(i18n, value))),
      ),
    ),
    h('h3', null, tr.matchedTitle),
    h(
      'ul',
      { class: 'chips' },
      r.matchedSignals.map((id) => h('li', null, signalName(i18n, id))),
    ),
    r.differingSignals.length > 0
      ? [
          h('h3', null, tr.differingTitle),
          h(
            'ul',
            { class: 'chips chips-muted' },
            r.differingSignals.map((id) => h('li', null, signalName(i18n, id))),
          ),
        ]
      : null,
  );
}

/**
 * The alert the comparison shows, or null when it shows none. A test that expired or no longer
 * exists asks for a new one on this page only while the visit is open: once it has ended, a new
 * test needs a reload. Whichever came first, the answer or the end, the text follows what the
 * page offers now; the other texts do not depend on the end, so the end leaves them in place.
 */
export function comparisonAlert(
  i18n: I18n,
  check: RevisitCheck,
  visitEnded: boolean,
): string | null {
  if (check.phase !== 'error') return null;
  const tr = i18n.t.revisit;
  switch (check.code) {
    case 'expired':
      return visitEnded ? tr.expiredReload : tr.expired;
    case 'not-found':
      return visitEnded ? tr.notFoundReload : tr.notFound;
    case 'not-ready':
      return tr.checkNotReady;
    default:
      return tr.failed;
  }
}

/**
 * The comparison shown when the page was opened from a test link. It goes right below the intro,
 * so the answer is the first thing a returning visitor sees.
 */
export function revisitResultSection(
  i18n: I18n,
  check: RevisitCheck,
  visitEnded = false,
): HTMLElement | null {
  const tr = i18n.t.revisit;
  if (check.phase === 'none') return null;
  const body =
    check.phase === 'loading'
      ? h('p', null, i18n.t.common.loading)
      : check.phase === 'done'
        ? result(i18n, check.result)
        : h('p', { role: 'alert' }, comparisonAlert(i18n, check, visitEnded));
  return section(
    { id: 'revisit-result', title: tr.resultTitle, busy: check.phase === 'loading' },
    h('div', { class: 'revisit-result' }, body),
  );
}

function startView(
  i18n: I18n,
  start: RevisitStart,
  actions: RevisitActions,
  endedNote: string | null,
): HTMLElement {
  const { t, f } = i18n;
  const tr = t.revisit;
  // Once the visit has ended, the note is all there is: no test link, and no error that asks to
  // try again what is no longer offered.
  if (start.phase === 'ready' && endedNote === null) {
    return h(
      'div',
      { class: 'revisit-start' },
      h('label', { for: 'revisit-link', class: 'field-label' }, tr.linkLabel),
      h(
        'div',
        { class: 'copy-row' },
        h('input', {
          id: 'revisit-link',
          type: 'text',
          readonly: true,
          value: start.url,
          spellcheck: 'false',
          onfocus: (event: Event) => (event.target as HTMLInputElement).select(),
        }),
        h('button', { type: 'button', id: 'revisit-copy', onclick: actions.onCopy }, t.common.copy),
      ),
      h('p', null, tr.instructions),
      h('p', { class: 'muted' }, tr.savedUntil(f.time(start.test.expiresAt))),
      h('p', { class: 'status', role: 'status' }, start.status),
      h(
        'button',
        { type: 'button', id: 'revisit-hide', class: 'secondary', onclick: actions.onHide },
        tr.hide,
      ),
    );
  }
  const starting = start.phase === 'starting';
  return h(
    'div',
    { class: 'revisit-start' },
    h('p', null, tr.explain),
    start.phase === 'error' && endedNote === null
      ? h('p', { role: 'alert' }, start.code === 'not-ready' ? tr.startNotReady : t.trust.failed)
      : null,
    // Without a session on the server a test cannot start: say why instead of offering it.
    endedNote !== null
      ? h('p', { id: 'revisit-ended', class: 'note', tabindex: '-1' }, endedNote)
      : h(
          'button',
          {
            type: 'button',
            id: 'revisit-start',
            onclick: actions.onStart,
            disabled: starting,
            'aria-disabled': starting ? 'true' : null,
          },
          starting ? tr.starting : tr.start,
        ),
  );
}

export function revisitSection(
  i18n: I18n,
  start: RevisitStart,
  actions: RevisitActions,
  /** Why the visit is over, when it is: shown in place of the start button. */
  endedNote: string | null = null,
): HTMLElement {
  const tr = i18n.t.revisit;
  return section(
    { id: 'revisit', title: tr.title, lede: tr.lede },
    startView(i18n, start, actions, endedNote),
  );
}
