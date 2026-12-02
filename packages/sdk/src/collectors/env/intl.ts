import { attempt, encodeJs, finiteOrNull, type JsValue } from '../../core/probe.js';
import { asString, readProp } from '../../core/read.js';
import type { Collector } from '../../core/types.js';

// Fixed inputs: part of the reproducibility contract (registry params).
const SAMPLE_INSTANT = '2026-01-02T03:04:05.006Z';
const SAMPLE_NUMBER = 1234567.891;
const SORT_STRINGS = [
  'a',
  'A',
  'ä',
  'b',
  'é',
  'e',
  'z',
  'Z',
  'ß',
  'ss',
  'æ',
  'ø',
  '가',
  'ㄱ',
  '漢',
  '1',
  '_',
];
const SUPPORTED_VALUE_KEYS = [
  'calendar',
  'collation',
  'currency',
  'numberingSystem',
  'timeZone',
  'unit',
] as const;

/** Raw locale, time zone and ICU data (registry: env.intl, catalog B5). */
export interface IntlRaw {
  /** `window.Intl` and `Intl.DateTimeFormat` exist. */
  readonly intl: boolean;
  readonly dateTimeFormat: boolean;
  /** From `new Intl.DateTimeFormat().resolvedOptions()`. */
  readonly timeZone: string | null;
  readonly locale: string | null;
  readonly calendar: string | null;
  readonly numberingSystem: string | null;
  /** hourCycle and hour12 resolved for an hour-only format. */
  readonly hourCycle: string | null;
  readonly hour12: boolean | null;
  /** `resolvedOptions()` of NumberFormat and Collator, as jsvalue. */
  readonly numberFormat: JsValue;
  readonly collator: JsValue;
  /** The current year, used for the offsets below (FingerprintJS's procedure). */
  readonly year: number;
  /** `getTimezoneOffset()` on 1 January and 1 July of `year` (DST rules) and now. */
  readonly timezoneOffsetJanuary: number | null;
  readonly timezoneOffsetJuly: number | null;
  readonly timezoneOffsetNow: number | null;
  /** Lengths of `Intl.supportedValuesOf(key)`: ICU data version. */
  readonly supportedValuesCount: Record<string, number | null>;
  /** Formatting samples in the default locale (ICU data version). */
  readonly samples: Record<string, string | null>;
  /** params.sortStrings sorted with `localeCompare` in the default locale. */
  readonly localeSort: string[] | null;
}

type IntlLike = typeof Intl;

function resolved(make: () => { resolvedOptions(): object }): Record<string, unknown> | null {
  const result = attempt(() => ({ ...make().resolvedOptions() }) as Record<string, unknown>);
  return result.ok ? result.value : null;
}

function sample(format: () => string): string | null {
  const result = attempt(format);
  return result.ok ? result.value : null;
}

export const intlCollector: Collector<IntlRaw> = {
  id: 'env.intl',
  version: 1,
  tier: 'T1',
  stability: 'S',
  cost: 'cheap',
  contexts: ['window', 'worker'],
  timeoutMs: 500,
  phase: 't0',
  params: {
    sampleInstant: SAMPLE_INSTANT,
    sampleNumber: SAMPLE_NUMBER,
    sortStrings: SORT_STRINGS,
    supportedValuesOf: SUPPORTED_VALUE_KEYS,
  },
  async collect({ env }) {
    const intl = readProp(env.global, 'Intl') as IntlLike | undefined;
    const DateCtor = (readProp(env.global, 'Date') as DateConstructor | undefined) ?? Date;
    if (!intl) {
      throw Object.assign(new Error('Intl is not available'), { name: 'NotSupportedError' });
    }
    const year = new DateCtor().getFullYear();
    const instant = new DateCtor(SAMPLE_INSTANT);
    const hourOnly = resolved(() => new intl.DateTimeFormat(undefined, { hour: 'numeric' }));
    const supportedValuesOf = readProp(intl, 'supportedValuesOf');
    const supportedValuesCount: Record<string, number | null> = {};
    for (const key of SUPPORTED_VALUE_KEYS) {
      const result = attempt(() =>
        typeof supportedValuesOf === 'function'
          ? ((supportedValuesOf as (k: string) => string[]).call(intl, key).length ?? null)
          : null,
      );
      supportedValuesCount[key] = result.ok ? result.value : null;
    }
    const sorted = attempt(() => [...SORT_STRINGS].sort((a, b) => a.localeCompare(b)));
    const dateTime = resolved(() => new intl.DateTimeFormat());
    return {
      intl: true,
      dateTimeFormat: typeof readProp(intl, 'DateTimeFormat') === 'function',
      timeZone: asString(dateTime?.timeZone),
      locale: asString(dateTime?.locale),
      calendar: asString(dateTime?.calendar),
      numberingSystem: asString(dateTime?.numberingSystem),
      hourCycle: asString(hourOnly?.hourCycle),
      hour12: typeof hourOnly?.hour12 === 'boolean' ? hourOnly.hour12 : null,
      numberFormat: encodeJs(resolved(() => new intl.NumberFormat())),
      collator: encodeJs(resolved(() => new intl.Collator())),
      year,
      timezoneOffsetJanuary: finiteOrNull(new DateCtor(year, 0, 1).getTimezoneOffset()),
      timezoneOffsetJuly: finiteOrNull(new DateCtor(year, 6, 1).getTimezoneOffset()),
      timezoneOffsetNow: finiteOrNull(new DateCtor().getTimezoneOffset()),
      supportedValuesCount,
      samples: {
        dateFullUtc: sample(() =>
          new intl.DateTimeFormat(undefined, {
            dateStyle: 'full',
            timeStyle: 'full',
            timeZone: 'UTC',
          }).format(instant),
        ),
        dateDefault: sample(() => instant.toLocaleString()),
        dateString: sample(() => instant.toString()),
        number: sample(() => new intl.NumberFormat().format(SAMPLE_NUMBER)),
        currency: sample(() =>
          new intl.NumberFormat(undefined, { style: 'currency', currency: 'EUR' }).format(
            SAMPLE_NUMBER,
          ),
        ),
        compact: sample(() =>
          new intl.NumberFormat(undefined, { notation: 'compact' }).format(SAMPLE_NUMBER),
        ),
        percent: sample(() => new intl.NumberFormat(undefined, { style: 'percent' }).format(0.256)),
        relativeTime: sample(() =>
          new intl.RelativeTimeFormat(undefined, { numeric: 'auto' }).format(-1, 'day'),
        ),
        list: sample(() => new intl.ListFormat(undefined).format(['a', 'b', 'c'])),
        pluralOrdinal: sample(() =>
          [1, 2, 3, 4, 11, 22]
            .map((n) => new intl.PluralRules(undefined, { type: 'ordinal' }).select(n))
            .join(','),
        ),
        displayRegion: sample(
          () => new intl.DisplayNames(undefined, { type: 'region' }).of('KR') ?? '',
        ),
        displayLanguage: sample(
          () => new intl.DisplayNames(undefined, { type: 'language' }).of('ko') ?? '',
        ),
      },
      localeSort: sorted.ok ? sorted.value : null,
    };
  },
};
