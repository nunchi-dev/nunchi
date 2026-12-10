import {
  type EvidenceSummary,
  REPORT_LAYERS,
  type ReportLayer,
  type StorageState,
} from '../data/model.js';
import { type I18n, LOCALE_NAMES, LOCALES, type Locale } from '../i18n/index.js';
import { PERSONA_IDS, type PersonaId } from '../mock/personas.js';
import { hashValue } from './components.js';
import { h } from './dom.js';

export function header(
  i18n: I18n,
  hrefFor: (locale: Locale) => string,
  onLocale: (locale: Locale) => void,
): HTMLElement {
  const { t, locale } = i18n;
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
        h('span', { class: 'brand-mark', 'aria-hidden': 'true' }),
        h('span', { class: 'brand-name' }, t.common.brand),
        h('span', { class: 'brand-tagline' }, t.common.tagline),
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
                  href: hrefFor(code),
                  hreflang: code,
                  lang: code,
                  'aria-current': code === locale ? 'true' : null,
                  onclick: (event: Event) => {
                    const e = event as MouseEvent;
                    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
                    event.preventDefault();
                    onLocale(code);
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

export interface IntroState {
  readonly sample: boolean;
  readonly persona: PersonaId;
  readonly pending: readonly ReportLayer[];
  readonly phase: 'loading' | 'done' | 'partial' | 'error';
}

export function intro(
  i18n: I18n,
  state: IntroState,
  onPersona: (persona: PersonaId) => void,
): HTMLElement {
  const { t, f } = i18n;
  const done = REPORT_LAYERS.filter((layer) => !state.pending.includes(layer)).map(
    (l) => t.layers[l],
  );
  const pending = state.pending.map((l) => t.layers[l]);
  const status =
    state.phase === 'error'
      ? t.intro.statusError
      : state.phase === 'partial'
        ? t.intro.statusPartial(f.list(pending))
        : state.pending.length === 0
          ? t.intro.statusDone
          : t.intro.statusCollecting(done.length ? f.list(done) : t.common.none, f.list(pending));
  return h(
    'div',
    { class: 'intro' },
    h('h1', null, t.intro.title),
    h('p', { class: 'lede' }, t.intro.lede),
    state.sample
      ? h(
          'div',
          { class: 'sample-banner' },
          h('p', null, t.intro.sampleBanner(t.personas[state.persona])),
          h(
            'p',
            { class: 'sample-picker' },
            h('label', { for: 'sample-persona' }, t.intro.samplePicker),
            h(
              'select',
              {
                id: 'sample-persona',
                onchange: (event: Event) =>
                  onPersona((event.target as HTMLSelectElement).value as PersonaId),
              },
              PERSONA_IDS.map((id) =>
                h('option', { value: id, selected: id === state.persona }, t.personas[id]),
              ),
            ),
          ),
        )
      : null,
    h('p', { class: 'status-line', role: 'status' }, status),
  );
}

export function sectionNav(i18n: I18n): HTMLElement {
  const { t } = i18n;
  const items: readonly [string, string][] = [
    ['network', t.layers.network],
    ['browser', t.layers.browser],
    ['verdicts', t.layers.verdicts],
    ['uniqueness', t.layers.uniqueness],
    ['adapters', t.layers.adapters],
    ['revisit', t.revisit.title],
    ['research', t.ali.title],
  ];
  return h(
    'nav',
    { class: 'section-nav', 'aria-label': t.common.onThisPage },
    h(
      'ul',
      null,
      items.map(([id, label]) => h('li', null, h('a', { href: `#${id}` }, label))),
    ),
  );
}

/**
 * Whether the page is done with the visit's session, and what it may say about that:
 * - `null`: the visit is open;
 * - `gone`: the visit ended with this page's own deletion, of a session the page had proof of;
 * - `unreached`: the server no longer finds the visit through this browser's cookies, and the page
 *   cannot tell why: it may have been deleted (in another tab, say) or have expired, or the
 *   cookies were cleared or blocked and the server still keeps it. A deletion answered for a
 *   session the page never had proof of ends here too.
 *
 * Either way nothing on the page uses the session again until a reload starts a new visit, and
 * the verdict, once set, does not change. Neither says that nothing is kept: no answer proves it.
 */
export type VisitEnd = null | 'gone' | 'unreached';

/** Why the visit is over, for the places that no longer offer what needs its session. */
export function endedNote({ t }: I18n, ended: VisitEnd): string | null {
  if (ended === null) return null;
  return ended === 'gone' ? t.trust.ended : t.trust.endedUnreached;
}

/**
 * The storage actions of the panel: ticking the contribute box, unticking it, withdrawing with the
 * button, and deleting. Unticking and withdrawing are the same opt-out to the server.
 */
export type StorageAction = 'opt-in' | 'opt-out' | 'withdraw' | 'delete';

export interface TrustState {
  /** null until the first report says what the server keeps. */
  readonly storage: StorageState | null;
  /** Sample data: the controls are simulated and nothing leaves the browser. */
  readonly sample: boolean;
  readonly confirmDelete: boolean;
  readonly busy: boolean;
  /** What the last action said. Once the visit has ended, `failedAction` goes before it. */
  readonly message: string;
  /**
   * The storage action that failed, until the server answers one or a report shows that it took
   * effect after all: what it was to undo may still be there. The end of the visit takes the box and the lines that showed so off the panel, so
   * the panel has to go on saying it.
   */
  readonly failedAction: StorageAction | null;
  readonly ended: VisitEnd;
}

/**
 * The contribute box can be changed: the visit is open and the server said what it keeps. (It is
 * also off while an action runs, which is no reason to stop offering it.)
 */
export function contributeOffered(state: TrustState): boolean {
  return state.storage !== null && state.ended === null;
}

/**
 * Withdrawing is offered while the panel lists contributions that the box cannot withdraw: those
 * of earlier visits, and this visit's once it has ended.
 */
export function withdrawOffered({ storage, ended }: TrustState): boolean {
  return Boolean(storage?.earlierContributions || (ended && storage?.contributing));
}

/**
 * What a failed storage action says, given the panel as it is now. A failure is always reported.
 * While the visit is open and the control is there, it asks to try again. Once the visit has
 * ended, it says what may still be kept, which the panel no longer shows, and what can still reach
 * it. (Deleting is always offered, so it may always ask to try again.)
 */
export function failureMessage({ t }: I18n, action: StorageAction, state: TrustState): string {
  const tt = t.trust;
  switch (action) {
    case 'opt-in':
      return contributeOffered(state) ? tt.failed : tt.contributeFailed(tt.delete);
    case 'opt-out':
    case 'withdraw': {
      const retry =
        action === 'opt-out'
          ? contributeOffered(state)
          : state.ended === null && withdrawOffered(state);
      return retry
        ? tt.failed
        : tt.withdrawFailed(withdrawOffered(state) ? tt.withdraw : null, tt.delete);
    }
    case 'delete':
      return state.ended === null ? tt.failed : tt.deleteFailed;
  }
}

/**
 * What the panel says under its controls: what the last action said. Once the visit has ended, a
 * failure that no answer has settled is said instead, for as long as it stands, so it reads the
 * same whether it came before the end or after it.
 */
function statusMessage(i18n: I18n, state: TrustState): string {
  if (state.ended === null || state.busy || state.failedAction === null) return state.message;
  return failureMessage(i18n, state.failedAction, state);
}

export interface TrustActions {
  readonly onContribute: (checked: boolean) => void;
  /** Withdraws every contribution, the earlier ones included. */
  readonly onWithdraw: () => void;
  readonly onDelete: () => void;
  readonly onConfirmDelete: () => void;
  readonly onCancelDelete: () => void;
}

export function trustPanel(
  i18n: I18n,
  state: TrustState,
  sourceUrl: string,
  actions: TrustActions,
  /** The server's current time, which retention times are compared with. */
  serverNow: Date = new Date(),
): HTMLElement {
  const { t, f } = i18n;
  const tt = t.trust;
  const { storage } = state;
  const earlier = storage?.earlierContributions ?? null;
  // Once the visit has ended, the panel says nothing about what the server keeps for it, and shows
  // contributions, this visit's included, only as the server last listed them.
  const contributedUntil =
    storage?.contributing && storage.retainUntil ? f.date(storage.retainUntil) : null;
  const visitLines = state.ended
    ? [
        contributedUntil
          ? tt.contributingLastListed(contributedUntil, tt.withdraw, tt.delete)
          : null,
      ]
    : storage
      ? [
          storage.stored && !storage.contributing && storage.retainUntil
            ? // Past its hour, the next retention sweep deletes the visit (demo API).
              new Date(storage.retainUntil) <= serverNow
              ? tt.deletingSoon
              : tt.keptBriefly(f.time(storage.retainUntil))
            : null,
          contributedUntil ? tt.contributing(contributedUntil) : null,
          storage.revisitTest ? tt.revisitKept(f.time(storage.revisitTest.expiresAt)) : null,
        ]
      : [];
  const statusLines = [
    ...visitLines,
    earlier
      ? (state.ended ? tt.earlierLastListed : tt.earlier)(
          earlier.sessions,
          f.number(earlier.sessions),
          f.date(earlier.retainUntil),
        )
      : null,
  ].filter((line): line is string => line !== null);
  return h(
    'aside',
    { class: 'trust', 'aria-labelledby': 'trust-title' },
    h('h2', { id: 'trust-title' }, tt.title),
    statusLines.map((line) => h('p', { class: 'trust-status' }, line)),
    state.sample ? h('p', { class: 'muted trust-sample' }, tt.sampleNote) : null,
    // Focus moves here when the visit ends, so that the reason is read out.
    state.ended
      ? h('p', { id: 'trust-ended', class: 'note', tabindex: '-1' }, endedNote(i18n, state.ended))
      : null,
    h(
      'div',
      { class: 'check' },
      h('input', {
        type: 'checkbox',
        id: 'trust-contribute',
        checked: storage?.contributing ?? false,
        disabled: state.busy || !contributeOffered(state),
        'aria-describedby': state.ended
          ? 'trust-ended trust-contribute-hint'
          : 'trust-contribute-hint',
        onchange: (event: Event) =>
          actions.onContribute((event.target as HTMLInputElement).checked),
      }),
      h('label', { for: 'trust-contribute' }, tt.contributeLabel),
    ),
    h('p', { id: 'trust-contribute-hint', class: 'muted' }, tt.contributeHint),
    // Earlier contributions belong to other sessions, so the checkbox above cannot withdraw them
    // while it is unticked; this button can. Once the visit has ended, the box is off and the
    // button is there for this visit's contribution too: the visitor cookie may still reach them,
    // and the answer says whether it did (withTrust).
    withdrawOffered(state)
      ? h(
          'button',
          {
            type: 'button',
            id: 'trust-withdraw',
            class: 'secondary',
            disabled: state.busy,
            onclick: actions.onWithdraw,
          },
          tt.withdraw,
        )
      : null,
    state.confirmDelete
      ? h(
          'div',
          {
            id: 'trust-delete-group',
            class: 'confirm',
            role: 'group',
            'aria-labelledby': 'trust-delete-question',
            // Focus moves here when the question appears, so that it is read out.
            tabindex: '-1',
          },
          h('p', { id: 'trust-delete-question' }, tt.deleteQuestion),
          h(
            'div',
            { class: 'button-row' },
            h(
              'button',
              {
                type: 'button',
                id: 'trust-delete-confirm',
                class: 'danger',
                disabled: state.busy,
                onclick: actions.onConfirmDelete,
              },
              tt.deleteConfirm,
            ),
            h(
              'button',
              {
                type: 'button',
                id: 'trust-delete-cancel',
                class: 'secondary',
                onclick: actions.onCancelDelete,
              },
              tt.deleteCancel,
            ),
          ),
        )
      : h(
          'button',
          { type: 'button', id: 'trust-delete', class: 'secondary', onclick: actions.onDelete },
          tt.delete,
        ),
    h('p', { class: 'status', role: 'status' }, statusMessage(i18n, state)),
    h('p', null, h('a', { href: sourceUrl, rel: 'noopener noreferrer' }, tt.source)),
    h('p', { class: 'muted' }, tt.noThirdParty),
  );
}

export function footer(
  i18n: I18n,
  registryVersion: string,
  evidence: EvidenceSummary | null,
  repositoryUrl: string,
): HTMLElement {
  const { t, f } = i18n;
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
        h('a', { href: repositoryUrl, rel: 'noopener noreferrer' }, t.footer.repository),
      ),
      h('p', { class: 'muted' }, t.footer.registry(registryVersion)),
      evidence
        ? h(
            'p',
            { class: 'muted' },
            `${t.footer.evidence(f.number(evidence.files))}: `,
            hashValue(evidence.merkleRoot, 12),
          )
        : null,
    ),
  );
}
