import { describe, expect, it } from 'vitest';
import { listLength, listOf } from '../../src/core/read.js';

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
