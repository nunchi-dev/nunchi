import { describe, expect, it } from 'vitest';
import { readConfig, shareOrigin } from '../src/config.js';
import { en } from '../src/i18n/en.js';
import { detectLocale, evidenceText, formatParam, i18n } from '../src/i18n/index.js';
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
          expect(evidenceText(lang, hit).localized, hit.finding).toBe(true);
          expect(evidenceText(lang, hit).text, hit.finding).not.toMatch(/undefined/);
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

/** W5's frozen findings for rules-v1 and the IP indicators (decision of 2026-12-02). */
const FINDINGS = [
  'ua-os-vs-platform',
  'chromium-without-grease',
  'ua-newer-than-features',
  'ua-older-than-features',
  'pq-key-share-missing',
  'h2-pseudo-header-order',
  'tcp-ttl-mismatch',
  'tunnel-from-hosting',
  'timezone-mismatch',
  'language-mismatch',
  'srflx-differs',
  'dns-country-mismatch',
  'context-mismatch',
  'clean-frame-mismatch',
  'apple-gpu-off-apple',
  'direct3d-off-windows',
  'metal-off-apple',
  'software-renderer',
  'virtual-gpu',
  'gpu-vendor-mismatch',
  'foreign-fonts',
  'cpu-arch-mismatch',
  'math-engine-mismatch',
  'noise-detected',
  'screen-geometry-impossible',
  'device-geometry-impossible',
  'apple-voices',
  'windows-voices',
  'codec-impossible',
  'automation-detected',
  'bot-behavior',
  'css-js-mismatch',
  'hosting-asn',
  'tor-exit',
  'vpn-list',
  'proxy-list',
  'getters-replaced',
];

const hit = (finding: string, params: Record<string, string | number | null | string[]>) => ({
  ruleId: 'some-rule',
  finding,
  params,
  summary: 'English summary.',
});

describe('evidence text', () => {
  it.each(['en', 'ko'] as const)('has a message for every frozen finding (%s)', (locale) => {
    const messages = i18n(locale).t.evidence as Record<string, unknown>;
    expect(FINDINGS.filter((finding) => typeof messages[finding] !== 'function')).toEqual([]);
  });

  it('names the countries of the time zone and of the IP address', () => {
    const params = {
      ipCountry: 'NL',
      timeZone: 'Europe/Brussels',
      timeZoneCountries: ['BE', 'LU'],
    };
    expect(evidenceText(i18n('en'), hit('timezone-mismatch', params)).text).toBe(
      'The countries that use your time zone (Europe/Brussels) are Belgium and Luxembourg, but your IP address is in Netherlands.',
    );
    expect(evidenceText(i18n('ko'), hit('timezone-mismatch', params)).text).toContain('벨기에');
  });

  it('formats numbers, countries, OS families, indicators, lists and screen sizes', () => {
    const ko = i18n('ko');
    const en = i18n('en');
    const dns = evidenceText(
      ko,
      hit('dns-country-mismatch', { resolverCountry: 'KR', ipCountry: 'NL' }),
    );
    expect(dns.text).toContain('대한민국');
    expect(dns.text).toContain('네덜란드');
    expect(
      evidenceText(en, hit('tunnel-from-hosting', { mss: 1380, asnType: 'hosting' })).text,
    ).toBe(
      'The maximum segment size 1,380 points to a tunnel, and the address belongs to a hosting network.',
    );
    expect(
      evidenceText(
        en,
        hit('tcp-ttl-mismatch', { tcpOs: 'unix', initialTtl: 64, ttl: 58, uaOs: 'windows' }),
      ).text,
    ).toBe(
      'The TCP handshake looks like a Unix-like system (initial TTL 64, received 58), but the User-Agent claims Windows.',
    );
    expect(
      evidenceText(en, hit('automation-detected', { indicators: ['webdriver', 'cdcProps'] })).text,
    ).toBe('Automation traces: navigator.webdriver is true and ChromeDriver properties.');
    expect(formatParam(en, 'screen', [1920, 1080])).toBe('1,920 × 1,080');
    expect(formatParam(en, 'srflx', ['198.51.100.7', '198.51.100.9'])).toBe(
      '198.51.100.7 and 198.51.100.9',
    );
    expect(formatParam(en, 'asOrg', null)).toBe('—');
  });

  it('falls back to the rule id, then to the English summary', () => {
    const en = i18n('en');
    const byRule = evidenceText(en, {
      ...hit('future-finding', {}),
      ruleId: 'standardized-values',
    });
    expect(byRule.localized).toBe(true);
    const unknown = evidenceText(en, hit('future-finding', {}));
    expect(unknown).toEqual({ text: 'English summary.', localized: false });
    expect(evidenceText(en, { ...hit('toString', {}), ruleId: 'constructor' }).localized).toBe(
      false,
    );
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
      probeZone: '',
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
