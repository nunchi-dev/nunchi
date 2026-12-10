/**
 * Font probing: many distinct font families measured on one page, through canvas `measureText`,
 * element `font-family` styles or `document.fonts.check()`, or a request for the full local font
 * list (`queryLocalFonts`). Installed fonts are the most identifying signal in Mozilla's measurement
 * of commercial fingerprinting scripts (CCS 2026).
 */

import type { CompleteFinding, Confidence } from '../findings.ts';
import { str, uniqueSorted } from '../util.ts';
import { type DetectContext, eventsOf, makeFinding } from './common.ts';

const SAMPLE_SIZE = 12;

export function detectFontProbing(ctx: DetectContext): CompleteFinding[] {
  const familyEvents = eventsOf(ctx, 'font.family');
  const localAccess = eventsOf(ctx, 'font.local-access');
  const families = new Map<string, string>();
  const vias: string[] = [];
  for (const item of familyEvents) {
    const family = str(item.event.data.family);
    if (!family) continue;
    const key = family.toLowerCase();
    if (!families.has(key)) families.set(key, family);
    const via = str(item.event.data.via);
    if (via) vias.push(via);
  }
  const threshold = ctx.options.fontFamilyThreshold;
  if (families.size < threshold && localAccess.length === 0) return [];
  const confidence: Confidence =
    localAccess.length > 0 || families.size >= threshold * 2 ? 'high' : 'medium';
  return [
    makeFinding(
      'fonts.probing',
      confidence,
      {
        families: families.size,
        via: uniqueSorted(vias),
        sample: [...families.values()].slice(0, SAMPLE_SIZE),
        localFontAccess: localAccess.length > 0,
      },
      [...localAccess, ...familyEvents],
    ),
  ];
}
