import type { EnvSummary } from './payload.js';
import { asNumber, asString, readProp, stringArray } from './read.js';
import { sha256Hex, utf8 } from './sha256.js';
import { stableStringify } from './stable.js';

// Limits from schemas/plan-request.schema.json ($defs.envSummary): a summary that exceeds them
// would make the plan request invalid, so values are clipped. The summary only decides whether
// stored signals are still valid; the full raw values travel in the signals themselves.
const MAX = { userAgent: 1024, brand: 128, brands: 16, platform: 128, language: 64, languages: 32 };

function clip(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) : text;
}

function nonNegativeInteger(value: unknown): number {
  const number = asNumber(value);
  return number !== null && Number.isFinite(number) && number > 0 ? Math.round(number) : 0;
}

function resolvedTimeZone(scope: object): string {
  try {
    const intl = readProp(scope, 'Intl') as typeof Intl | undefined;
    return asString(intl?.DateTimeFormat().resolvedOptions().timeZone) ?? '';
  } catch {
    return '';
  }
}

function uaBrands(navigator: unknown): string[] | undefined {
  const brands = readProp(readProp(navigator, 'userAgentData'), 'brands');
  if (!Array.isArray(brands)) return undefined;
  const out: string[] = [];
  for (const entry of brands.slice(0, MAX.brands)) {
    const brand = asString(readProp(entry, 'brand'));
    const version = asString(readProp(entry, 'version'));
    if (brand !== null && version !== null) out.push(clip(`${brand}/${version}`, MAX.brand));
  }
  return out;
}

/**
 * Reads the low-cost environment summary sent with `POST /plan` (docs/specs/dedup.md). Volatile
 * values (window size, battery, network quality) are left out on purpose.
 */
export function readEnvSummary(scope: object = globalThis): EnvSummary {
  const navigator = readProp(scope, 'navigator');
  const screen = readProp(scope, 'screen');
  const language = asString(readProp(navigator, 'language'));
  const languages =
    stringArray(readProp(navigator, 'languages')) ?? (language === null ? [] : [language]);
  const ratio = asNumber(readProp(scope, 'devicePixelRatio'));
  const brands = uaBrands(navigator);
  const summary: EnvSummary = {
    userAgent: clip(asString(readProp(navigator, 'userAgent')) ?? '', MAX.userAgent),
    platform: clip(asString(readProp(navigator, 'platform')) ?? '', MAX.platform),
    languages: languages.slice(0, MAX.languages).map((l) => clip(l, MAX.language)),
    timeZone: clip(resolvedTimeZone(scope), 64),
    screen: [
      nonNegativeInteger(readProp(screen, 'width')),
      nonNegativeInteger(readProp(screen, 'height')),
      nonNegativeInteger(readProp(screen, 'colorDepth')),
    ],
    devicePixelRatio: ratio !== null && Number.isFinite(ratio) && ratio > 0 ? ratio : 1,
    hardwareConcurrency: nonNegativeInteger(readProp(navigator, 'hardwareConcurrency')),
  };
  return brands === undefined ? summary : { ...summary, uaBrands: brands };
}

/**
 * `envDigest`: lowercase hex SHA-256 of the canonical JSON of the summary (sorted keys, no
 * whitespace, arrays in order, shortest round-trip numbers), as `stableStringify` writes it.
 */
export function envDigest(summary: EnvSummary): Promise<string> {
  return sha256Hex(utf8(stableStringify(summary)));
}
