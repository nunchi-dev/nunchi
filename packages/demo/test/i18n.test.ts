import { describe, expect, it } from 'vitest';
import { readConfig, shareOrigin } from '../src/config.js';
import { en } from '../src/i18n/en.js';
import { detectLocale, i18n, ruleMessage } from '../src/i18n/index.js';
import { ko } from '../src/i18n/ko.js';
import { generateReport } from '../src/mock/generate.js';
import { PERSONA_IDS, PERSONAS } from '../src/mock/personas.js';
import { parseAkamai } from '../src/ui/network.js';

/** Keys and function arities, so that a missing translation fails the test. */
function shape(value: unknown, path = ''): string[] {
  if (typeof value === 'function') return [`${path}()${value.length}`];
  if (value && typeof value === 'object')
    return Object.entries(value)
      .sort(([a], [b]) => a.localeCompare(b))
      .flatMap(([key, inner]) => shape(inner, `${path}.${key}`));
  return [path];
}

describe('messages', () => {
  it('has the same keys in English and Korean', () => {
    expect(shape(ko)).toEqual(shape(en));
  });

  it('has no empty strings', () => {
    for (const messages of [en, ko]) {
      const empty = shape(messages).filter((key) => {
        const value = key
          .split('()')[0]
          ?.split('.')
          .slice(1)
          .reduce<unknown>((node, part) => (node as Record<string, unknown>)?.[part], messages);
        return typeof value === 'string' && value.trim() === '';
      });
      expect(empty).toEqual([]);
    }
  });

  it.each(['en', 'ko'] as const)(
    'localizes every rule, label and signal the sample data uses (%s)',
    (locale) => {
      const lang = i18n(locale);
      for (const persona of PERSONA_IDS) {
        for (const hit of PERSONAS[persona].rules) {
          expect(ruleMessage(lang, hit.ruleId, hit.params), hit.ruleId).toBeTruthy();
          for (const label of hit.labels) expect(lang.t.verdicts.labels[label], label).toBeTruthy();
        }
        const report = generateReport(persona);
        for (const s of report.uniqueness?.rarestSignals ?? [])
          expect(lang.t.signals[s.signal], s.signal).toBeTruthy();
      }
    },
  );
});

describe('detectLocale', () => {
  it('prefers ?lang=, then the browser languages, then English', () => {
    expect(detectLocale('?lang=ko', ['en-US'])).toBe('ko');
    expect(detectLocale('?lang=xx', ['ko-KR', 'en'])).toBe('ko');
    expect(detectLocale('', ['de-DE', 'en-GB'])).toBe('en');
    expect(detectLocale('', ['fr'])).toBe('en');
  });
});

describe('ruleMessage', () => {
  it('formats numbers and country codes for the locale', () => {
    const text = ruleMessage(i18n('ko'), 'dns-country-vs-ip', {
      resolverCountry: 'KR',
      ipCountry: 'NL',
    });
    expect(text).toContain('대한민국');
    expect(text).toContain('네덜란드');
    expect(ruleMessage(i18n('en'), 'small-mss-datacenter', { mss: 1380, asOrg: 'X' })).toContain(
      '1,380',
    );
  });

  it('returns undefined for unknown rules and inherited keys', () => {
    expect(ruleMessage(i18n('en'), 'no-such-rule', {})).toBeUndefined();
    expect(ruleMessage(i18n('en'), 'toString', {})).toBeUndefined();
  });
});

describe('config', () => {
  it('falls back to sample data and the public repository', () => {
    const config = readConfig({});
    expect(config).toEqual({
      publicOrigin: '',
      apiBase: '',
      sourceUrl: 'https://github.com/nunchi-dev/nunchi/tree/main/server',
      samplePersona: 'windows-chrome',
    });
    expect(shareOrigin(config, 'http://127.0.0.1:5173')).toBe('http://127.0.0.1:5173');
  });

  it('normalizes the configured origin and API base', () => {
    const config = readConfig({
      NUNCHI_DEMO_PUBLIC_ORIGIN: ' https://demo.example/some/path/ ',
      NUNCHI_DEMO_API_BASE: 'https://collect.example/api/',
      NUNCHI_DEMO_SAMPLE_PERSONA: 'brave-vpn',
    });
    expect(config.publicOrigin).toBe('https://demo.example');
    expect(config.apiBase).toBe('https://collect.example/api');
    expect(config.samplePersona).toBe('brave-vpn');
    expect(shareOrigin(config, 'http://localhost')).toBe('https://demo.example');
    expect(readConfig({ NUNCHI_DEMO_SAMPLE_PERSONA: 'nope' }).samplePersona).toBe('windows-chrome');
  });

  it('rejects an origin that is not http(s)', () => {
    expect(() => readConfig({ NUNCHI_DEMO_PUBLIC_ORIGIN: 'javascript:alert(1)' })).toThrow();
  });
});

describe('parseAkamai', () => {
  it('names SETTINGS identifiers and pseudo-headers', () => {
    expect(parseAkamai('1:65536;2:0;4:6291456;6:262144|15663105|0|m,a,s,p')).toEqual({
      settings: [
        ['HEADER_TABLE_SIZE', '65536'],
        ['ENABLE_PUSH', '0'],
        ['INITIAL_WINDOW_SIZE', '6291456'],
        ['MAX_HEADER_LIST_SIZE', '262144'],
      ],
      windowUpdate: '15663105',
      priority: '0',
      headerOrder: [':method', ':authority', ':scheme', ':path'],
    });
    expect(parseAkamai('7:1|0|0|m')?.settings).toEqual([['0x7', '1']]);
    expect(parseAkamai('not a fingerprint')).toBeNull();
  });
});
