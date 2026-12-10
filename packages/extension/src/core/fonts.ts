/**
 * Extracts the probed family from CSS `font-family` lists and `font` shorthands. Font probing
 * measures text in a candidate family with a generic fallback (`'Candidate', monospace`), so the
 * first non-generic family is the one being tested.
 */

const GENERIC_FAMILIES = new Set([
  'serif',
  'sans-serif',
  'monospace',
  'cursive',
  'fantasy',
  'system-ui',
  'ui-serif',
  'ui-sans-serif',
  'ui-monospace',
  'ui-rounded',
  'math',
  'emoji',
  'fangsong',
  'inherit',
  'initial',
  'unset',
  'revert',
  'revert-layer',
  'default',
]);

const SYSTEM_FONT_KEYWORDS = new Set([
  'caption',
  'icon',
  'menu',
  'message-box',
  'small-caption',
  'status-bar',
]);

const SIZE_THEN_FAMILY =
  /(?:^|\s)(?:xx-small|x-small|small|medium|large|x-large|xx-large|xxx-large|larger|smaller|[+-]?(?:\d+\.?\d*|\.\d+)(?:px|pt|pc|em|rem|ex|ch|vw|vh|vmin|vmax|cm|mm|in|q|%|cap|ic|lh|rlh))(?:\s*\/\s*\S+)?\s+(.+)$/i;

/** First non-generic family of a `font-family` value, case preserved, quotes removed. */
export function probedFamily(fontFamily: string): string | undefined {
  for (const family of splitFamilies(fontFamily)) {
    if (!GENERIC_FAMILIES.has(family.toLowerCase())) return family;
  }
  return undefined;
}

/** Probed family of a CSS `font` shorthand such as `italic 12px/1.5 "Fira Sans", serif`. */
export function probedFamilyFromShorthand(font: string): string | undefined {
  const value = font.trim();
  if (SYSTEM_FONT_KEYWORDS.has(value.toLowerCase())) return undefined;
  const match = SIZE_THEN_FAMILY.exec(value);
  return match?.[1] ? probedFamily(match[1]) : undefined;
}

function splitFamilies(value: string): string[] {
  const families: string[] = [];
  let current = '';
  let quote: string | undefined;
  for (const char of value) {
    if (quote) {
      if (char === quote) quote = undefined;
      else current += char;
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === ',') {
      families.push(current);
      current = '';
    } else {
      current += char;
    }
  }
  families.push(current);
  return families.map((f) => f.trim().replace(/\s+/g, ' ')).filter((f) => f !== '');
}
