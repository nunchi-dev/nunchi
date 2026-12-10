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
  /**
   * `window.Intl` and `Intl.DateTimeFormat` exist. Values read through a missing one are null;
   * `year`, the offsets, `dateDefault`, `dateString` and `localeSort` come from Date and String
   * methods and are recorded either way.
   */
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

/** `read(Intl)`, or `null` when the scope has no Intl or the read throws. */
function fromIntl<T>(intl: IntlLike | null, read: (api: IntlLike) => T): T | null {
  if (intl === null) return null;
  const result = attempt(() => read(intl));
  return result.ok ? result.value : null;
}

/** A copy of `make(Intl).resolvedOptions()`, or `null`. */
function resolved(
  intl: IntlLike | null,
  make: (api: IntlLike) => { resolvedOptions(): object },
): Record<string, unknown> | null {
  return fromIntl(intl, (api) => ({ ...make(api).resolvedOptions() }) as Record<string, unknown>);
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
    // A missing Intl or DateTimeFormat is data, not a failure: FingerprintJS records it
    // (dateTimeLocale -1 or -2) and then takes the time zone from the offsets.
    const intl = (readProp(env.global, 'Intl') || null) as IntlLike | null;
    const DateCtor = (readProp(env.global, 'Date') as DateConstructor | undefined) ?? Date;
    const year = new DateCtor().getFullYear();
    const instant = new DateCtor(SAMPLE_INSTANT);
    const hourOnly = resolved(
      intl,
      (api) => new api.DateTimeFormat(undefined, { hour: 'numeric' }),
    );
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
    const dateTime = resolved(intl, (api) => new api.DateTimeFormat());
    return {
      intl: intl !== null,
      dateTimeFormat: typeof readProp(intl, 'DateTimeFormat') === 'function',
      timeZone: asString(dateTime?.timeZone),
      locale: asString(dateTime?.locale),
      calendar: asString(dateTime?.calendar),
      numberingSystem: asString(dateTime?.numberingSystem),
      hourCycle: asString(hourOnly?.hourCycle),
      hour12: typeof hourOnly?.hour12 === 'boolean' ? hourOnly.hour12 : null,
      numberFormat: encodeJs(resolved(intl, (api) => new api.NumberFormat())),
      collator: encodeJs(resolved(intl, (api) => new api.Collator())),
      year,
      timezoneOffsetJanuary: finiteOrNull(new DateCtor(year, 0, 1).getTimezoneOffset()),
      timezoneOffsetJuly: finiteOrNull(new DateCtor(year, 6, 1).getTimezoneOffset()),
      timezoneOffsetNow: finiteOrNull(new DateCtor().getTimezoneOffset()),
      supportedValuesCount,
      samples: {
        dateFullUtc: fromIntl(intl, (api) =>
          new api.DateTimeFormat(undefined, {
            dateStyle: 'full',
            timeStyle: 'full',
            timeZone: 'UTC',
          }).format(instant),
        ),
        dateDefault: sample(() => instant.toLocaleString()),
        dateString: sample(() => instant.toString()),
        number: fromIntl(intl, (api) => new api.NumberFormat().format(SAMPLE_NUMBER)),
        currency: fromIntl(intl, (api) =>
          new api.NumberFormat(undefined, { style: 'currency', currency: 'EUR' }).format(
            SAMPLE_NUMBER,
          ),
        ),
        compact: fromIntl(intl, (api) =>
          new api.NumberFormat(undefined, { notation: 'compact' }).format(SAMPLE_NUMBER),
        ),
        percent: fromIntl(intl, (api) =>
          new api.NumberFormat(undefined, { style: 'percent' }).format(0.256),
        ),
        relativeTime: fromIntl(intl, (api) =>
          new api.RelativeTimeFormat(undefined, { numeric: 'auto' }).format(-1, 'day'),
        ),
        list: fromIntl(intl, (api) => new api.ListFormat(undefined).format(['a', 'b', 'c'])),
        pluralOrdinal: fromIntl(intl, (api) =>
          [1, 2, 3, 4, 11, 22]
            .map((n) => new api.PluralRules(undefined, { type: 'ordinal' }).select(n))
            .join(','),
        ),
        displayRegion: fromIntl(
          intl,
          (api) => new api.DisplayNames(undefined, { type: 'region' }).of('KR') ?? '',
        ),
        displayLanguage: fromIntl(
          intl,
          (api) => new api.DisplayNames(undefined, { type: 'language' }).of('ko') ?? '',
        ),
      },
      localeSort: sorted.ok ? sorted.value : null,
    };
  },
};
