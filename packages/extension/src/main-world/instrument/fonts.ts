/**
 * Font probing: families measured through canvas `measureText`, set on element styles
 * (`fontFamily`, `font`, `setProperty`) or checked with `document.fonts.check()`, and requests
 * for the local font list. Each distinct family is reported once per document.
 */

import type { FontVia } from '../../core/events.ts';
import { probedFamily, probedFamilyFromShorthand } from '../../core/fonts.ts';
import { getterOf, hookAccessor, hookMethod, protoOf, type Win } from '../hooks.ts';
import { P } from '../pristine.ts';
import type { Recorder } from '../recorder.ts';

const MAX_FAMILIES = 2000;
const MAX_CACHE = 512;
/** Distinct families after which the probing script counts as fingerprinting. */
const FINGERPRINTING_AFTER = 10;

export function instrumentFonts(win: Win, rec: Recorder): void {
  const shorthandCache = new P.Map<string, string | undefined>();
  const fromShorthand = (font: string): string | undefined => {
    if (shorthandCache.has(font)) return shorthandCache.get(font);
    if (shorthandCache.size >= MAX_CACHE) shorthandCache.clear();
    const family = probedFamilyFromShorthand(font);
    shorthandCache.set(font, family);
    return family;
  };

  const report = (via: FontVia, family: string | undefined, api: string) => {
    if (!family) return;
    const key = `${via}|${family.toLowerCase()}`;
    if (rec.fontFamilies.has(key) || rec.fontFamilies.size >= MAX_FAMILIES) return;
    rec.fontFamilies.add(key);
    rec.record(
      'font.family',
      api,
      { via, family: family.slice(0, 120) },
      { fingerprinting: rec.fontFamilies.size >= FINGERPRINTING_AFTER },
    );
  };

  for (const name of ['CanvasRenderingContext2D', 'OffscreenCanvasRenderingContext2D']) {
    const proto = protoOf(win, name);
    const fontOf = getterOf(proto, 'font');
    hookMethod(proto, 'measureText', (self) => {
      const font = fontOf(self);
      if (typeof font === 'string') report('canvas', fromShorthand(font), `${name}.measureText`);
    });
  }

  // Firefox exposes style properties on CSS2Properties, the current specification on
  // CSSStyleProperties, older Chromium on CSSStyleDeclaration.
  for (const name of ['CSSStyleProperties', 'CSS2Properties', 'CSSStyleDeclaration']) {
    const proto = protoOf(win, name);
    hookAccessor(proto, 'fontFamily', {
      set: (_self, value) => {
        if (typeof value === 'string') report('css', probedFamily(value), `${name}.fontFamily`);
      },
    });
    hookAccessor(proto, 'font', {
      set: (_self, value) => {
        if (typeof value === 'string') report('css', fromShorthand(value), `${name}.font`);
      },
    });
  }
  hookMethod(protoOf(win, 'CSSStyleDeclaration'), 'setProperty', (_self, args) => {
    const [property, value] = args;
    if (typeof property !== 'string' || typeof value !== 'string') return;
    if (property === 'font-family') {
      report('css', probedFamily(value), 'CSSStyleDeclaration.setProperty');
    } else if (property === 'font') {
      report('css', fromShorthand(value), 'CSSStyleDeclaration.setProperty');
    }
  });

  hookMethod(protoOf(win, 'FontFaceSet'), 'check', (_self, args) => {
    if (typeof args[0] === 'string')
      report('fontfaceset', fromShorthand(args[0]), 'FontFaceSet.check');
  });

  const onLocalFonts = () =>
    rec.record('font.local-access', 'window.queryLocalFonts', {}, { fingerprinting: true });
  if (!hookMethod(win, 'queryLocalFonts', onLocalFonts)) {
    hookMethod(protoOf(win, 'Window'), 'queryLocalFonts', onLocalFonts);
  }
}
