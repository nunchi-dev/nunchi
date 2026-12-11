import { en, type Messages } from './en.js';
import { ko } from './ko.js';

export type { Messages };

export const LOCALES = ['en', 'ko'] as const;
export type Locale = (typeof LOCALES)[number];

export const LOCALE_NAMES: Record<Locale, string> = { en: 'English', ko: '한국어' };

const MESSAGES: Record<Locale, Messages> = { en, ko };

export function isLocale(value: unknown): value is Locale {
  return typeof value === 'string' && (LOCALES as readonly string[]).includes(value);
}

/** `?lang=` wins, then the browser's language preferences, then English. Nothing is stored. */
export function detectLocale(search: string, languages: readonly string[]): Locale {
  const requested = new URLSearchParams(search).get('lang');
  if (isLocale(requested)) return requested;
  for (const tag of languages) {
    const base = tag.toLowerCase().split('-')[0];
    if (isLocale(base)) return base;
  }
  return 'en';
}

export interface Formatters {
  readonly locale: Locale;
  number(value: number, maximumFractionDigits?: number): string;
  /** Rounded and compact: 48K, 4.8만. */
  compact(value: number): string;
  percent(fraction: number, maximumFractionDigits?: number): string;
  /** An instant (date and time), as its date in the reader's time zone. */
  date(iso: string): string;
  /**
   * A calendar day, `YYYY-MM-DD`. The report states days in UTC (a counting window runs from 00:00Z
   * on its first day), so the day is shown as it is, not shifted into the reader's time zone.
   */
  day(isoDate: string): string;
  time(iso: string): string;
  /** A time of day to the second, for a wait of seconds. */
  clock(iso: string): string;
  list(items: readonly string[]): string;
  /** Country or region name for an ISO 3166-1 alpha-2 code. */
  region(code: string): string;
}

export function formatters(locale: Locale): Formatters {
  const tag = locale === 'ko' ? 'ko-KR' : 'en-US';
  const list = new Intl.ListFormat(tag, { style: 'long', type: 'conjunction' });
  const regions = new Intl.DisplayNames([tag], { type: 'region', fallback: 'code' });
  return {
    locale,
    number: (value, maximumFractionDigits = 2) =>
      new Intl.NumberFormat(tag, { maximumFractionDigits }).format(value),
    compact: (value) =>
      new Intl.NumberFormat(tag, { notation: 'compact', maximumFractionDigits: 1 }).format(value),
    percent: (fraction, maximumFractionDigits = 0) =>
      new Intl.NumberFormat(tag, { style: 'percent', maximumFractionDigits }).format(fraction),
    date: (iso) => new Intl.DateTimeFormat(tag, { dateStyle: 'medium' }).format(new Date(iso)),
    day: (isoDate) =>
      new Intl.DateTimeFormat(tag, { dateStyle: 'medium', timeZone: 'UTC' }).format(
        new Date(`${isoDate.slice(0, 10)}T00:00:00Z`),
      ),
    time: (iso) => new Intl.DateTimeFormat(tag, { timeStyle: 'short' }).format(new Date(iso)),
    clock: (iso) => new Intl.DateTimeFormat(tag, { timeStyle: 'medium' }).format(new Date(iso)),
    list: (items) => list.format(items),
    region: (code) => {
      try {
        return regions.of(code.toUpperCase()) ?? code;
      } catch {
        return code;
      }
    },
  };
}

export interface I18n {
  readonly locale: Locale;
  readonly t: Messages;
  readonly f: Formatters;
}

export function i18n(locale: Locale): I18n {
  return { locale, t: MESSAGES[locale], f: formatters(locale) };
}

type EvidenceMessage = (params: Readonly<Record<string, string | undefined>>) => string;
type Param = string | number | boolean | null | readonly string[] | readonly number[];

/** Display name of an OS family value; `unix` comes from the TCP TTL rule. */
export function osName({ t }: I18n, value: string): string {
  const names = t.os as Readonly<Record<string, string>>;
  return Object.hasOwn(names, value) ? (names[value] ?? value) : value;
}

/**
 * A rule parameter formatted for the locale: numbers with separators, `*Country` codes as region
 * names, `*Os` values as OS names, indicator ids as phrases, lists joined, screen sizes as W × H.
 */
export function formatParam(i18n: I18n, key: string, value: Param): string {
  const { t, f } = i18n;
  const indicators = t.indicators as Readonly<Record<string, string>>;
  const one = (item: string | number | boolean | null): string => {
    if (item === null) return '—';
    if (typeof item === 'number') return f.number(item);
    if (typeof item === 'boolean') return item ? t.common.yes : t.common.no;
    if (/Countr(y|ies)$/.test(key)) return f.region(item);
    if (/Os$/.test(key)) return osName(i18n, item);
    if (key === 'indicators')
      return Object.hasOwn(indicators, item) ? (indicators[item] ?? item) : item;
    return item;
  };
  if (Array.isArray(value)) {
    const [w, h] = value;
    if (key === 'screen' && value.length === 2 && typeof w === 'number' && typeof h === 'number')
      return `${f.number(w)} × ${f.number(h)}`;
    return f.list(value.map(one));
  }
  return one(value as string | number | boolean | null);
}

/**
 * Localized explanation of a rule hit: by `finding`, else by `ruleId`, else the producer's English
 * `summary` (returned with `localized: false`).
 */
export function evidenceText(
  i18n: I18n,
  evidence: {
    readonly ruleId: string;
    readonly finding: string;
    readonly params: Readonly<Record<string, Param>>;
    readonly summary: string;
  },
): { readonly text: string; readonly localized: boolean } {
  const messages = i18n.t.evidence as unknown as Readonly<Record<string, EvidenceMessage>>;
  const key = [evidence.finding, evidence.ruleId].find((id) => Object.hasOwn(messages, id));
  const message = key ? messages[key] : undefined;
  if (!message) return { text: evidence.summary, localized: false };
  const params = Object.fromEntries(
    Object.entries(evidence.params).map(([name, value]) => [name, formatParam(i18n, name, value)]),
  );
  return { text: message(params), localized: true };
}
