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
  date(iso: string): string;
  time(iso: string): string;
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
    time: (iso) => new Intl.DateTimeFormat(tag, { timeStyle: 'short' }).format(new Date(iso)),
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

type RuleMessage = (params: Readonly<Record<string, string>>) => string;

/**
 * Localized explanation of a consistency rule, or undefined for rules the UI does not know.
 * Numbers are formatted for the locale and `…Country` codes become region names.
 */
export function ruleMessage(
  { t, f }: I18n,
  ruleId: string,
  params: Readonly<Record<string, string | number | boolean>>,
): string | undefined {
  const rules = t.rules as unknown as Readonly<Record<string, RuleMessage | undefined>>;
  const message = Object.hasOwn(rules, ruleId) ? rules[ruleId] : undefined;
  if (!message) return undefined;
  const text = Object.fromEntries(
    Object.entries(params).map(([key, value]) => {
      if (typeof value === 'number') return [key, f.number(value)];
      if (typeof value === 'string' && key.endsWith('Country')) return [key, f.region(value)];
      return [key, String(value)];
    }),
  );
  return message(text);
}
