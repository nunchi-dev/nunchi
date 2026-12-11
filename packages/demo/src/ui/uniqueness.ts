import type { Uniqueness } from '../data/model.js';
import type { I18n } from '../i18n/index.js';
import { outdatedNote, pending, section, signalName, withStyle } from './components.js';
import { h } from './dom.js';

export interface ShareActions {
  readonly canShare: boolean;
  readonly status: string;
  readonly onSave: () => void;
  readonly onShare: () => void;
  readonly onCopyLink: () => void;
}

export const RAREST_SHOWN = 5;

/** Bits of identifying information: log2 of "one in N". */
export function bits(oneIn: number): number {
  return Math.log2(Math.max(1, oneIn));
}

/**
 * How likely two random browsers of a sample share a fingerprint, from its Simpson index: one in N
 * pairs. An index of 0 means that no two browsers of the sample match, which a small sample often
 * shows; that is stated with the number of pairs compared, never as one in infinitely many.
 */
export function pairOdds(i18n: I18n, simpson: number, sampleSize: number): string {
  const { t, f } = i18n;
  if (!(simpson > 0)) return t.uniqueness.noPair(f.number((sampleSize * (sampleSize - 1)) / 2, 0));
  const n = 1 / simpson;
  // Below ten the decimals carry the information: one in 1.23 pairs is not one in 1.
  return t.uniqueness.pairOneIn(f.number(n, n < 10 ? 2 : 0));
}

function hero(i18n: I18n, u: Uniqueness): HTMLElement {
  const { t, f } = i18n;
  const tu = t.uniqueness;
  const os = t.os[u.os];
  return h(
    'div',
    { class: 'hero-card' },
    h('p', { class: 'hero-figure' }, tu.oneIn(f.number(u.oneIn, 0))),
    h(
      'p',
      { class: 'hero-sentence' },
      u.matches === 0
        ? tu.matchesNone(f.number(u.sampleSize), os)
        : tu.matchesSome(f.number(u.sampleSize), os, f.number(u.matches)),
    ),
    h(
      'p',
      { class: 'sample-size' },
      tu.sample(
        f.number(u.sampleSize),
        os,
        u.dataset.label,
        f.day(u.window.from),
        f.day(u.window.to),
      ),
    ),
    h('p', { class: 'note' }, tu.caveat),
    h('p', { class: 'muted' }, tu.compared(u.fingerprint, u.algorithm)),
  );
}

function cohorts(i18n: I18n, u: Uniqueness): HTMLElement {
  const { t, f } = i18n;
  const tu = t.uniqueness;
  return h(
    'div',
    { class: 'table-wrap', role: 'region', 'aria-labelledby': 'cohorts-caption', tabindex: '0' },
    h(
      'table',
      { class: 'data-table' },
      h(
        'caption',
        { id: 'cohorts-caption' },
        h('span', { class: 'caption-title' }, tu.cohortsTitle),
        h('span', { class: 'caption-text' }, tu.cohortsCaption),
      ),
      h(
        'thead',
        null,
        h(
          'tr',
          null,
          h('th', { scope: 'col' }, tu.colOs),
          h('th', { scope: 'col', class: 'num' }, tu.colSample),
          h('th', { scope: 'col' }, tu.colUnique),
          h('th', { scope: 'col', class: 'num' }, tu.colPair),
        ),
      ),
      h(
        'tbody',
        null,
        u.cohorts.map((cohort) => {
          const you = cohort.os === u.os;
          return h(
            'tr',
            { class: you ? 'is-you' : null },
            h(
              'th',
              { scope: 'row' },
              t.os[cohort.os],
              you ? h('span', { class: 'you-marker' }, ` (${tu.you})`) : null,
            ),
            h('td', { class: 'num' }, f.number(cohort.sampleSize)),
            h(
              'td',
              null,
              h(
                'span',
                { class: 'meter-row' },
                withStyle(
                  h(
                    'span',
                    { class: 'meter', 'aria-hidden': 'true' },
                    h('span', { class: 'meter-fill' }),
                  ),
                  { '--value': `${(cohort.shareUnique * 100).toFixed(1)}%` },
                ),
                h('span', { class: 'meter-value' }, f.percent(cohort.shareUnique)),
              ),
            ),
            h('td', { class: 'num' }, pairOdds(i18n, cohort.simpson, cohort.sampleSize)),
          );
        }),
      ),
    ),
  );
}

function rarest(i18n: I18n, u: Uniqueness): HTMLElement {
  const { f } = i18n;
  const tu = i18n.t.uniqueness;
  // The producer lists every measured signal; the card shows the rarest few.
  const shown = u.rarestSignals.slice(0, RAREST_SHOWN);
  const maxBits = Math.max(1, ...shown.map((s) => bits(s.oneIn)));
  return h(
    'figure',
    { class: 'bar-list' },
    h(
      'figcaption',
      null,
      h('span', { class: 'caption-title' }, tu.rarestTitle),
      h('span', { class: 'caption-text' }, tu.rarestCaption),
    ),
    h(
      'ol',
      null,
      shown.map((item) =>
        h(
          'li',
          null,
          h('span', { class: 'bar-label' }, signalName(i18n, item.signal)),
          withStyle(
            h('span', { class: 'bar-track', 'aria-hidden': 'true' }, h('span', { class: 'bar' })),
            { '--value': `${((bits(item.oneIn) / maxBits) * 100).toFixed(1)}%` },
          ),
          h(
            'span',
            { class: 'bar-value' },
            tu.oneIn(f.number(item.oneIn, 0)),
            h('span', { class: 'aside' }, ` · ${tu.bits(f.number(bits(item.oneIn), 1))}`),
          ),
        ),
      ),
    ),
  );
}

function shareBox(i18n: I18n, actions: ShareActions): HTMLElement {
  const ts = i18n.t.uniqueness.share;
  return h(
    'div',
    { class: 'share-box' },
    h('h3', null, ts.title),
    h(
      'div',
      { class: 'button-row' },
      h('button', { type: 'button', id: 'share-save', onclick: actions.onSave }, ts.save),
      actions.canShare
        ? h('button', { type: 'button', id: 'share-native', onclick: actions.onShare }, ts.share)
        : null,
      h('button', { type: 'button', id: 'share-copy', onclick: actions.onCopyLink }, ts.copyLink),
    ),
    h('p', { class: 'muted' }, ts.note),
    h('p', { class: 'status', role: 'status' }, actions.status),
  );
}

export function uniquenessSection(
  i18n: I18n,
  uniqueness: Uniqueness | null,
  actions: ShareActions,
  note: string | null = null,
  outdated = false,
): HTMLElement {
  const tu = i18n.t.uniqueness;
  return section(
    { id: 'uniqueness', title: tu.title, busy: !uniqueness && note === null },
    uniqueness
      ? [
          outdatedNote(i18n, outdated),
          h(
            'div',
            { class: 'uniqueness-grid' },
            h('div', { class: 'uniqueness-main' }, hero(i18n, uniqueness), shareBox(i18n, actions)),
            rarest(i18n, uniqueness),
          ),
          cohorts(i18n, uniqueness),
        ]
      : pending(i18n, note),
  );
}
