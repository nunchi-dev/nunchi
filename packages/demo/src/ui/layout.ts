import {
  ANALYSIS_LAYERS,
  type EvidenceSummary,
  REPORT_LAYERS,
  type ReportLayer,
  type StorageState,
} from '../data/model.js';
import type { DataSourceError } from '../data/source.js';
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

export interface LoadingState {
  readonly pending: readonly ReportLayer[];
  readonly phase: 'loading' | 'done' | 'partial' | 'error';
  /** For `error`: why, when it is known. */
  readonly failure: {
    readonly code: DataSourceError['code'];
    readonly retryAfterMs: number | null;
  } | null;
  /** A report has arrived: what it lacks of the analysis is not analysed yet. */
  readonly reported: boolean;
  /** The layers that come from an earlier analysis: the next one is due. */
  readonly outdated: readonly ReportLayer[];
  /** The visit has ended: nothing is to come any more. */
  readonly ended: boolean;
  /** The server asked the page to wait until then before it sends the browser's values again. */
  readonly retryAt: string | null;
}

export interface IntroState {
  readonly sample: boolean;
  readonly persona: PersonaId;
  /** The status line (loadingStatus). */
  readonly status: string;
}

/** How far the loading of the results is, for the status line. */
export function loadingStatus({ t, f }: I18n, state: LoadingState): string {
  const ti = t.intro;
  const names = (layers: readonly ReportLayer[]) => f.list(layers.map((l) => t.layers[l]));
  const { pending, outdated, phase, ended } = state;
  const previous = ended ? t.common.previousAnalysis : ti.statusPrevious(names(outdated));
  const said = (...parts: (string | null)[]) => parts.filter((part) => part !== null).join(' ');
  if (phase === 'error') {
    const wait = state.failure?.retryAfterMs ?? null;
    const failed = state.reported ? ti.statusFailed : ti.statusError;
    const missing = pending.filter((layer) => !outdated.includes(layer));
    return said(
      state.reported && missing.length > 0 ? ti.statusPartial(names(missing)) : null,
      outdated.length > 0 ? previous : null,
      wait !== null
        ? ti.statusBusy(f.number(Math.ceil(wait / 1000)))
        : state.failure?.code === 'network'
          ? ti.statusOffline
          : failed,
    );
  }
  if (phase === 'partial') {
    const lacking = pending.filter((layer) => !outdated.includes(layer));
    const unanalysed =
      state.reported && !ended ? lacking.filter((layer) => ANALYSIS_LAYERS.has(layer)) : [];
    const missing = lacking.filter((layer) => !unanalysed.includes(layer));
    return said(
      missing.length > 0 ? ti.statusPartial(names(missing)) : null,
      unanalysed.length > 0 ? ti.statusNotAnalysed(names(unanalysed)) : null,
      outdated.length > 0 ? previous : null,
    );
  }
  if (pending.length === 0) return ti.statusDone;
  if (state.retryAt) return ti.statusWaiting(f.clock(state.retryAt));
  const done = REPORT_LAYERS.filter((layer) => !pending.includes(layer));
  return ti.statusCollecting(done.length ? names(done) : t.common.none, names(pending));
}

export function intro(
  i18n: I18n,
  state: IntroState,
  onPersona: (persona: PersonaId) => void,
): HTMLElement {
  const { t } = i18n;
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
    h('p', { class: 'status-line', role: 'status' }, state.status),
  );
}

export function sectionNav(i18n: I18n): HTMLElement {
  const { t } = i18n;
  const items: readonly [string, string][] = [
    ['network', t.layers.network],
    ['browser', t.layers.browser],
    ['sent', t.sent.nav],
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
  /** What the last action said; `failedAction` goes before it. */
  readonly message: string;
  /** The storage action that failed, until the server answers one (statusMessage). */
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
 * What the panel says under its controls: what the last action said. While a storage action has
 * failed and no other has been answered since, it says that instead. A failed request proves
 * nothing, as the server may have done what it asked before the answer was lost: so the panel says
 * only that it got no confirmation, what may be true, and what can still be done about it. That
 * asks to try again only with a control that is offered.
 */
function statusMessage({ t }: I18n, state: TrustState): string {
  const tt = t.trust;
  if (state.busy || state.failedAction === null) return state.message;
  switch (state.failedAction) {
    case 'opt-in':
      return tt.contributeUnconfirmed(contributeOffered(state), tt.delete);
    case 'opt-out':
      if (contributeOffered(state)) return tt.withdrawUnconfirmed(true, null, tt.delete);
      break;
    case 'withdraw':
      break;
    case 'delete':
      return tt.deleteUnconfirmed(tt.delete);
  }
  return tt.withdrawUnconfirmed(false, withdrawOffered(state) ? tt.withdraw : null, tt.delete);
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
  const contributionLine = earlier
    ? (state.ended ? tt.earlierLastListed : tt.earlier)(
        earlier.sessions,
        f.number(earlier.sessions),
        f.date(earlier.retainUntil),
      )
    : null;
  // After a storage action that failed, the page does not know what is kept, or until when: until
  // one is answered, it says only that (statusMessage). What was confirmed before may be wrong.
  const statusLines = (state.failedAction === null ? [...visitLines, contributionLine] : []).filter(
    (line): line is string => line !== null,
  );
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
