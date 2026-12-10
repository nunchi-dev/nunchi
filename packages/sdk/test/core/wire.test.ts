import { describe, expect, it } from 'vitest';
import { readEnvSummary } from '../../src/core/env-summary.js';
import type { CollectPayload } from '../../src/core/payload.js';
import {
  encodeJs,
  hasLoneSurrogate,
  isWellFormedString,
  toWellFormedString,
} from '../../src/core/probe.js';
import { toWire, wellFormedTree, wireRaw } from '../../src/core/wire.js';

const HIGH = String.fromCharCode(0xd800);
const LOW = String.fromCharCode(0xdc00);
const PAIR = String.fromCharCode(0xd83d, 0xde00); // U+1F600
const FFFD = String.fromCharCode(0xfffd);

/** I-JSON: the serialised text has no surrogate escape and no unpaired surrogate. */
function expectIJson(value: unknown): void {
  const text = JSON.stringify(value);
  expect(text).not.toMatch(/\\ud[89a-f][0-9a-f]{2}/i);
  expect(isWellFormedString(text)).toBe(true);
}

describe('well-formed strings', () => {
  const samples = ['', 'plain', PAIR, `a${HIGH}b`, `${LOW}x`, `x${HIGH}`, `${PAIR}${LOW}`];

  it('agree with String.prototype.isWellFormed, including the pattern fallback', () => {
    for (const sample of samples) {
      const native = (sample as unknown as { isWellFormed(): boolean }).isWellFormed();
      expect(isWellFormedString(sample), JSON.stringify(sample)).toBe(native);
      expect(hasLoneSurrogate(sample), JSON.stringify(sample)).toBe(!native);
    }
  });

  it('replace unpaired surrogates with U+FFFD only where loss is acceptable', () => {
    expect(toWellFormedString(`a${HIGH}b${PAIR}`)).toBe(`a${FFFD}b${PAIR}`);
    expect(toWellFormedString(PAIR)).toBe(PAIR);
  });
});

describe('encodeJs strings', () => {
  it('keeps well-formed strings and writes the code units of the others', () => {
    expect(encodeJs(`x${PAIR}`)).toBe(`x${PAIR}`);
    expect(encodeJs(`a${HIGH}b`)).toEqual({ $js: 'string', v: [0x61, 0xd800, 0x62] });
    expect(encodeJs([`${LOW}`])).toEqual([{ $js: 'string', v: [0xdc00] }]);
  });

  it('makes member and constructor names well-formed', () => {
    expect(encodeJs({ [`k${HIGH}`]: 1 })).toEqual({ [`k${FFFD}`]: 1 });
  });
});

describe('toWire', () => {
  const payload = {
    payloadVersion: 1,
    sid: 's_8f2c41d0a7e94b1c',
    page: { origin: 'https://lab.example', path: `/p${HIGH}` },
    signals: [
      {
        id: 'env.navigator',
        v: 1,
        ctx: 'window',
        ok: true,
        err: null,
        ms: 1,
        raw: { userAgent: `UA${HIGH}`, list: ['ok', `${LOW}`], nested: { [`m${LOW}`]: PAIR } },
        rawRuns: [{ name: `${HIGH}` }, { name: 'ok' }],
      },
      {
        id: 'render.webgpu',
        v: 1,
        ctx: 'window',
        ok: false,
        err: { name: 'SyntaxError', message: `'${HIGH}' is not a valid selector` },
        ms: 2,
      },
    ],
    skipped: [{ id: 'hw.geolocation', reason: 'consent' }],
  } as unknown as CollectPayload;

  it('keeps raw strings losslessly and envelope strings well-formed, in member order', () => {
    const wire = toWire(payload) as Record<string, unknown>;
    expect(Object.keys(wire)).toEqual(Object.keys(payload));
    const [navigator, webgpu] = wire.signals as Array<Record<string, unknown>>;
    expect(navigator?.raw).toEqual({
      userAgent: { $js: 'string', v: [0x55, 0x41, 0xd800] },
      list: ['ok', { $js: 'string', v: [0xdc00] }],
      nested: { [`m${FFFD}`]: PAIR },
    });
    expect(navigator?.rawRuns).toEqual([{ name: { $js: 'string', v: [0xd800] } }, { name: 'ok' }]);
    expect(webgpu?.err).toEqual({
      name: 'SyntaxError',
      message: `'${FFFD}' is not a valid selector`,
    });
    expect(wire.page).toEqual({ origin: 'https://lab.example', path: `/p${FFFD}` });
    expectIJson(wire);
  });

  it('passes tagged values through and honours toJSON like JSON.stringify', () => {
    const tagged = { $js: 'number', v: 'NaN' };
    expect(wireRaw({ tagged, when: new Date(0) })).toEqual({
      tagged,
      when: '1970-01-01T00:00:00.000Z',
    });
    expect(wellFormedTree({ [`a${HIGH}`]: [`b${LOW}`] })).toEqual({ [`a${FFFD}`]: [`b${FFFD}`] });
  });
});

describe('env summary for the plan request', () => {
  it('never splits a surrogate pair and never sends an unpaired surrogate', () => {
    const userAgent = `${'x'.repeat(1023)}${PAIR}`; // the pair straddles the 1024 limit
    const summary = readEnvSummary({
      navigator: { userAgent, platform: `Linux${HIGH}`, languages: ['en'] },
      screen: { width: 1, height: 1, colorDepth: 24 },
    });
    expect(summary.userAgent).toBe('x'.repeat(1023));
    expect(summary.platform).toBe(`Linux${FFFD}`);
    expectIJson(summary);
  });
});
