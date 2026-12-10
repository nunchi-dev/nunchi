/**
 * English and Korean catalogs: same keys and placeholders, every message the code asks for
 * exists, and the store limits on name and description hold.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FINDING_IDS, type Finding, TECHNIQUES } from '../../src/core/findings.ts';
import { describeFinding, FACT_KEYS, messageKey } from '../../src/extension/describe.ts';
import type { Translate } from '../../src/extension/i18n.ts';

interface Message {
  message: string;
  placeholders?: Record<string, { content: string }>;
}
type Catalog = Record<string, Message>;

const root = join(import.meta.dirname, '..', '..');
const load = (locale: string): Catalog =>
  JSON.parse(readFileSync(join(root, 'static', '_locales', locale, 'messages.json'), 'utf8'));
const en = load('en');
const ko = load('ko');

/** chrome.i18n semantics: `$NAME$` refers to a placeholder whose content is `$1`..`$9`. */
function translator(catalog: Catalog): Translate {
  return (key, substitutions = []) => {
    const entry = catalog[key];
    if (!entry) return key;
    return entry.message.replace(/\$([A-Za-z0-9_]+)\$/g, (_, name: string) => {
      const content = entry.placeholders?.[name.toLowerCase()]?.content ?? '';
      return content.replace(/\$(\d)/g, (_m, index: string) =>
        String(substitutions[Number(index) - 1] ?? ''),
      );
    });
  };
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? sourceFiles(path) : [path];
  });
}

describe('message catalogs', () => {
  it('have the same keys in English and Korean', () => {
    expect(Object.keys(ko).sort()).toEqual(Object.keys(en).sort());
  });

  it('use valid keys, non-empty messages and declared placeholders', () => {
    for (const catalog of [en, ko]) {
      for (const [key, entry] of Object.entries(catalog)) {
        expect(key).toMatch(/^[A-Za-z0-9_]+$/);
        expect(entry.message.trim()).not.toBe('');
        const used = [...entry.message.matchAll(/\$([A-Za-z0-9_]+)\$/g)].map((m) =>
          m[1]?.toLowerCase(),
        );
        expect(used.sort()).toEqual(Object.keys(entry.placeholders ?? {}).sort());
        expect(Object.keys(ko[key]?.placeholders ?? {}).sort()).toEqual(
          Object.keys(en[key]?.placeholders ?? {}).sort(),
        );
      }
    }
  });

  it('fit the store limits for name (75) and description (132)', () => {
    for (const catalog of [en, ko]) {
      expect(catalog.extName?.message.length).toBeLessThanOrEqual(75);
      expect(catalog.extDescription?.message.length).toBeLessThanOrEqual(132);
    }
  });

  it('cover every finding, technique, severity, confidence and fact', () => {
    const required = [
      ...FINDING_IDS.flatMap((id) => [messageKey(id, 'title'), messageKey(id, 'summary')]),
      ...TECHNIQUES.map((technique) => messageKey(technique)),
      ...['high', 'medium', 'low'].flatMap((level) => [`severity_${level}`, `confidence_${level}`]),
      ...FACT_KEYS.map((fact) => `fact_${fact}`),
    ];
    for (const key of required) expect(en, key).toHaveProperty(key);
  });

  it('cover every key referenced in the sources and pages', () => {
    const files = [...sourceFiles(join(root, 'src')), ...sourceFiles(join(root, 'static'))].filter(
      (f) => /\.(ts|html)$/.test(f),
    );
    const referenced = new Set<string>();
    for (const file of files) {
      const text = readFileSync(file, 'utf8');
      for (const match of text.matchAll(/\bt\('([A-Za-z0-9_]+)'/g))
        referenced.add(match[1] as string);
      for (const match of text.matchAll(/data-i18n(?:-title)?="([A-Za-z0-9_]+)"/g)) {
        referenced.add(match[1] as string);
      }
      for (const match of text.matchAll(/__MSG_([A-Za-z0-9_]+)__/g))
        referenced.add(match[1] as string);
    }
    expect(referenced.size).toBeGreaterThan(20);
    for (const key of referenced) expect(en, key).toHaveProperty(key);
  });
});

describe('describeFinding', () => {
  const finding: Finding = {
    id: 'audio.hidden-context',
    technique: 'audio',
    severity: 'high',
    confidence: 'high',
    facts: {
      chain: ['OscillatorNode(sawtooth, 440 Hz)', 'GainNode(gain 0)', 'AudioDestinationNode'],
      contextClosed: false,
      runningForMs: 30_000,
      readback: [],
      unexpectedFact: 3,
    },
    scripts: [],
    evidence: [0],
    count: 1,
    firstSeen: 12,
    relatedSignals: [],
  };

  it('localizes titles, facts and units in English', () => {
    const text = describeFinding(finding, translator(en));
    expect(text.title).toBe('Hidden audio context');
    expect(text.severity).toBe('High');
    expect(text.facts).toEqual([
      {
        label: 'Audio graph',
        value: 'OscillatorNode(sawtooth, 440 Hz) → GainNode(gain 0) → AudioDestinationNode',
      },
      { label: 'Context closed', value: 'no' },
      { label: 'Still running after', value: '30 s' },
      { label: 'unexpectedFact', value: '3' },
    ]);
  });

  it('localizes in Korean', () => {
    const text = describeFinding(finding, translator(ko));
    expect(text.title).toBe('숨은 오디오 컨텍스트');
    expect(text.facts[1]).toEqual({ label: '컨텍스트 닫힘', value: '아니요' });
    expect(text.facts[2]).toEqual({ label: '계속 실행 중', value: '30초' });
  });
});
