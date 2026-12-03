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
  number(value: number, maximumFractionDigits?: number): string;
  percent(fraction: number, maximumFractionDigits?: number): string;
  date(iso: string): string;
  dateTime(iso: string): string;
}

export function formatters(locale: Locale): Formatters {
  const tag = locale === 'ko' ? 'ko-KR' : 'en-US';
  return {
    number: (value, maximumFractionDigits = 0) =>
      new Intl.NumberFormat(tag, { maximumFractionDigits }).format(value),
    percent: (fraction, maximumFractionDigits = 1) =>
      new Intl.NumberFormat(tag, { style: 'percent', maximumFractionDigits }).format(fraction),
    date: (iso) =>
      new Intl.DateTimeFormat(tag, { dateStyle: 'medium', timeZone: 'UTC' }).format(new Date(iso)),
    dateTime: (iso) =>
      new Intl.DateTimeFormat(tag, {
        dateStyle: 'short',
        timeStyle: 'short',
        timeZone: 'UTC',
      }).format(new Date(iso)),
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
