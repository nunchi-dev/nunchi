import { describe, expect, it } from 'vitest';
import { readEnvSummary } from '../../src/core/env-summary.js';
import { listLength, listOf, stringArray } from '../../src/core/read.js';

describe('listOf', () => {
  it('reads the key from every item, without the items that have no string there', () => {
    expect(listOf([{ type: 'a' }, null, { type: 1 }, { type: 'b' }], 'type')).toEqual(['a', 'b']);
    expect(listOf([], 'type')).toEqual([]);
    expect(listOf(undefined, 'type')).toBeNull();
  });

  // Review finding sdk-env-css-r6-3: an endless list froze the page.
  it.each([Number.POSITIVE_INFINITY, Number.NaN, -1, 1.5, 10_001, 4e9, '3'])(
    'is null for a list no browser has (length %s)',
    (length) => {
      expect(listOf({ length }, 'type')).toBeNull();
      expect(listLength({ length })).toBeNull();
    },
  );
});

describe('stringArray', () => {
  it('keeps the strings of an array', () => {
    expect(stringArray(['ko', 1, null, 'en'])).toEqual(['ko', 'en']);
    expect(stringArray([])).toEqual([]);
    expect(stringArray('ko')).toBeNull();
    expect(stringArray({ length: 1, 0: 'ko' })).toBeNull();
  });

  // Review finding sdk-env-css-r7-2: navigator.languages froze the page before any collector ran.
  it('is null for an array no browser has', () => {
    const endless = new Proxy([], {
      get: (target, key) =>
        key === 'length' ? Number.POSITIVE_INFINITY : Reflect.get(target, key),
    });
    const revoked = Proxy.revocable([], {});
    revoked.revoke();
    for (const languages of [new Array(4_294_967_295), endless, revoked.proxy]) {
      expect(stringArray(languages)).toBeNull();
      const summary = readEnvSummary({ navigator: { language: 'ko', languages } });
      expect(summary.languages).toEqual(['ko']);
    }
  });
});
