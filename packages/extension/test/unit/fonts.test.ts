import { describe, expect, it } from 'vitest';
import { probedFamily, probedFamilyFromShorthand } from '../../src/core/fonts.ts';

describe('probedFamily', () => {
  it.each([
    ["'Andale Mono', monospace", 'Andale Mono'],
    ['"Segoe UI",sans-serif', 'Segoe UI'],
    ['Arial', 'Arial'],
    ['monospace, "Fira Code"', 'Fira Code'],
    ['  Noto   Sans  KR , serif', 'Noto Sans KR'],
    ['"a, b", serif', 'a, b'],
  ])('%s → %s', (value, expected) => {
    expect(probedFamily(value)).toBe(expected);
  });

  it('returns nothing for generic-only lists', () => {
    expect(probedFamily('serif, sans-serif, monospace')).toBeUndefined();
    expect(probedFamily('inherit')).toBeUndefined();
    expect(probedFamily('')).toBeUndefined();
  });
});

describe('probedFamilyFromShorthand', () => {
  it.each([
    ["72px 'Andale Mono', monospace", 'Andale Mono'],
    ['italic bold 12px/30px Georgia, serif', 'Georgia'],
    ['small-caps 700 1.2em "Malgun Gothic"', 'Malgun Gothic'],
    ['condensed 10.5pt Calibri', 'Calibri'],
    ['x-large Verdana', 'Verdana'],
    ['14px Arial', 'Arial'],
  ])('%s → %s', (font, expected) => {
    expect(probedFamilyFromShorthand(font)).toBe(expected);
  });

  it('ignores system font keywords, generic families and invalid values', () => {
    expect(probedFamilyFromShorthand('caption')).toBeUndefined();
    expect(probedFamilyFromShorthand('72px monospace')).toBeUndefined();
    expect(probedFamilyFromShorthand('Arial')).toBeUndefined();
  });
});
