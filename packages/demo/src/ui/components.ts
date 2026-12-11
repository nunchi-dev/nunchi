import { SIGNALS, type SignalId } from '@nunchi/sdk';
import type { Observed } from '../data/model.js';
import type { I18n } from '../i18n/index.js';
import { type Child, h } from './dom.js';

export type Tone = 'critical' | 'warning' | 'good' | 'neutral' | 'info';

/** A card with a heading. */
export function card(
  title: string,
  children: readonly Child[],
  attrs: { readonly class?: string; readonly id?: string } = {},
): HTMLElement {
  return h(
    'article',
    { class: ['card', attrs.class].filter(Boolean).join(' '), id: attrs.id },
    h('h3', { class: 'card-title' }, title),
    children,
  );
}

/** Label and value pairs. */
export function facts(rows: readonly (readonly [string, Child] | null | false)[]): HTMLElement {
  return h(
    'dl',
    { class: 'facts' },
    rows.map((row) =>
      row ? h('div', { class: 'fact' }, h('dt', null, row[0]), h('dd', null, row[1])) : null,
    ),
  );
}

/** Values that must not be translated or reflowed oddly: hashes, addresses, fingerprints. */
export function mono(value: string, attrs: { readonly class?: string } = {}): HTMLElement {
  return h(
    'code',
    { class: ['mono', attrs.class].filter(Boolean).join(' '), translate: 'no' },
    value,
  );
}

/** Shortens a long hex digest for display; the full value stays in the title and copy text. */
export function shortHash(value: string, keep = 16): string {
  return value.length > keep + 1 ? `${value.slice(0, keep)}…` : value;
}

export function hashValue(value: string, keep = 16): HTMLElement {
  const element = mono(shortHash(value, keep));
  element.title = value;
  return element;
}

export function badge(text: string, tone: Tone = 'neutral', icon?: string): HTMLElement {
  return h(
    'span',
    { class: `badge badge-${tone}` },
    icon ? h('span', { class: 'badge-icon', 'aria-hidden': 'true' }, icon) : null,
    text,
  );
}

export function yesNo({ t }: I18n, value: boolean | null): string {
  if (value === null) return t.common.unknown;
  return value ? t.common.yes : t.common.no;
}

export function signalName({ t }: I18n, id: SignalId): string {
  return t.signals[id] ?? id;
}

/** "From net.tls.clienthello (T0)": the registry signals behind a value. */
export function provenance(i18n: I18n, signals: readonly SignalId[]): HTMLElement {
  const ids = signals.map((id, i) => [i > 0 ? ', ' : '', mono(id)]);
  const tiers = [...new Set(signals.map((id) => SIGNALS[id]?.tier).filter(Boolean))].join(', ');
  return h(
    'p',
    { class: 'provenance' },
    `${i18n.t.common.source}: `,
    ids,
    tiers ? ` (${tiers})` : '',
  );
}

/** Renders an observed value, or a plain explanation of why it is missing. */
export function observed<T>(i18n: I18n, value: Observed<T>, render: (value: T) => Child): Child {
  if (value.status === 'ok') return render(value.value);
  return h(
    'p',
    { class: 'missing' },
    badge(i18n.t.common.notAvailable, 'neutral', '–'),
    ' ',
    i18n.t.missing[value.reason],
    value.detail ? [' ', h('span', { class: 'missing-detail', lang: 'en' }, value.detail)] : null,
  );
}

/** A card for one observed value: title, value, what it reveals and where it came from. */
export function observedCard<T>(
  i18n: I18n,
  title: string,
  value: Observed<T>,
  render: (value: T) => Child,
  reveals?: string,
): HTMLElement {
  return card(title, [
    observed(i18n, value, render),
    reveals ? h('p', { class: 'reveals' }, reveals) : null,
    provenance(i18n, value.signals),
  ]);
}

export interface SectionOptions {
  readonly id: string;
  readonly title: string;
  readonly lede?: string;
  readonly busy?: boolean;
  readonly headerExtra?: Child;
}

/** A page section with a heading; `busy` marks it as still loading for assistive technology. */
export function section(options: SectionOptions, ...children: Child[]): HTMLElement {
  const headingId = `${options.id}-title`;
  return h(
    'section',
    {
      class: 'report-section',
      id: options.id,
      'aria-labelledby': headingId,
      'aria-busy': options.busy ? 'true' : null,
    },
    h(
      'header',
      { class: 'section-header' },
      h('h2', { id: headingId }, options.title),
      options.headerExtra,
      options.lede ? h('p', { class: 'lede' }, options.lede) : null,
    ),
    children,
  );
}

export function loading({ t }: I18n): HTMLElement {
  return h(
    'p',
    { class: 'loading' },
    h('span', { class: 'spinner', 'aria-hidden': 'true' }),
    t.common.loading,
  );
}

/**
 * The body of a layer that has not arrived: a spinner while it may still come, and afterwards the
 * note that says why it did not.
 */
export function pending(i18n: I18n, note: string | null): HTMLElement {
  return note === null ? loading(i18n) : h('p', { class: 'missing not-ready' }, note);
}

/** What a layer is told with when it comes from an analysis before the newest values; null else. */
export function outdatedNote({ t }: I18n, outdated: boolean): HTMLElement | null {
  return outdated ? h('p', { class: 'note outdated' }, t.common.previousAnalysis) : null;
}

/** Sets CSS custom properties through the CSSOM, which a strict style-src policy allows. */
export function withStyle<E extends HTMLElement | SVGElement>(
  element: E,
  properties: Readonly<Record<string, string>>,
): E {
  for (const [name, value] of Object.entries(properties)) element.style.setProperty(name, value);
  return element;
}

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}
