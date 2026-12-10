/**
 * Font probing: families measured through canvas `measureText`, measured on elements whose inline
 * style names them (`offsetWidth`, `offsetHeight`, `getBoundingClientRect`), set on element styles
 * (`fontFamily`, `font`, `setProperty`) or checked with `document.fonts.check()`, and requests for
 * the local font list. Each distinct family is reported once per document, or in Radar's build
 * once per script that measures it.
 *
 * Chromium implements `style.fontFamily` as a named property of each style object, with no
 * prototype setter to observe; the measurement hooks cover it there.
 */

import type { FontVia } from '../../core/events.ts';
import { probedFamily, probedFamilyFromShorthand } from '../../core/fonts.ts';
import { arg, getterOf, hookAccessor, hookMethod, methodOf, protoOf, type Win } from '../hooks.ts';
import type { Recorder } from '../recorder.ts';
import { lowerOf, SafeMap, sliceOf } from '../safe.ts';

const MAX_FAMILIES = 2000;
const MAX_CACHE = 512;
/** Distinct families after which the probing script counts as fingerprinting. */
const FINGERPRINTING_AFTER = 10;
/**
 * Where each script's families are reported, the calling script is looked up on this many calls
 * that measure a family, then on every so many, and on so many of a document's calls in all.
 */
const FAMILY_LOOKUPS = 200;
const FAMILY_SAMPLE = 16;
const MAX_LOOKUPS = 50_000;

export function instrumentFonts(win: Win, rec: Recorder): void {
  const shorthandCache = new SafeMap<string, string | undefined>();
  const fromShorthand = (font: string): string | undefined => {
    if (shorthandCache.has(font)) return shorthandCache.get(font);
    if (shorthandCache.size >= MAX_CACHE) shorthandCache.clear();
    const family = probedFamilyFromShorthand(font);
    shorthandCache.set(font, family);
    return family;
  };

  const familyCache = new SafeMap<string, string | undefined>();
  const fromFamilyList = (value: string): string | undefined => {
    if (familyCache.has(value)) return familyCache.get(value);
    if (familyCache.size >= MAX_CACHE) familyCache.clear();
    const family = probedFamily(value);
    familyCache.set(value, family);
    return family;
  };

  const calls = new SafeMap<string, number>();
  let lookups = 0;
  const report = (via: FontVia, family: string | undefined, api: string) => {
    if (!family) return;
    const key = `${via}|${lowerOf(family)}`;
    if (rec.everyScript) {
      // Which script calls is read from a stack, too costly for every call of a page that
      // measures text all the time. So past a family's first calls only a sample is looked up:
      // the others repeat what is known already (review findings radar-r7-2 and -r9-1).
      const before = calls.get(key);
      if (before === undefined && calls.size >= MAX_FAMILIES) {
        rec.suppress('font.family', api);
        return;
      }
      const count = (before ?? 0) + 1;
      calls.set(key, count);
      if (count > FAMILY_LOOKUPS && (count - FAMILY_LOOKUPS) % FAMILY_SAMPLE !== 0) return;
      if (lookups >= MAX_LOOKUPS) {
        rec.suppress('font.family', api);
        return;
      }
      lookups += 1;
      rec.recordIf('font.family', api, { via, family: sliceOf(family, 0, 120) }, (script) => {
        const own = `${key}|${script?.url ?? ''}`;
        if (rec.fontFamilies.has(own)) return false;
        rec.fontFamilies.add(own);
        return true;
      });
      return;
    }
    if (rec.fontFamilies.has(key) || rec.fontFamilies.size >= MAX_FAMILIES) return;
    rec.fontFamilies.add(key);
    rec.record(
      'font.family',
      api,
      { via, family: sliceOf(family, 0, 120) },
      { fingerprinting: rec.fontFamilies.size >= FINGERPRINTING_AFTER },
    );
  };

  // Indexed loops: child frames are instrumented while page scripts run (see safe.ts).
  const contexts = ['CanvasRenderingContext2D', 'OffscreenCanvasRenderingContext2D'];
  for (let i = 0; i < contexts.length; i++) {
    const name = contexts[i] as string;
    const proto = protoOf(win, name);
    const fontOf = getterOf(proto, 'font');
    hookMethod(proto, 'measureText', (self) => {
      const font = fontOf(self);
      if (typeof font === 'string') report('canvas', fromShorthand(font), `${name}.measureText`);
    });
  }

  // Measuring an element whose inline style names a family: the usual way to probe fonts with
  // DOM elements. Cheap when the element has no inline font-family, which is the common case.
  const elementProto = protoOf(win, 'HTMLElement');
  const inlineStyle = getterOf(elementProto, 'style');
  const getPropertyValue = methodOf(protoOf(win, 'CSSStyleDeclaration'), 'getPropertyValue');
  const onMeasure = (self: unknown, api: string) => {
    const style = inlineStyle(self);
    if (!style) return;
    const value = getPropertyValue(style, 'font-family');
    if (typeof value === 'string' && value !== '') report('css', fromFamilyList(value), api);
  };
  const measures = ['offsetWidth', 'offsetHeight'];
  for (let i = 0; i < measures.length; i++) {
    const name = measures[i] as string;
    hookAccessor(elementProto, name, { get: (self) => onMeasure(self, `HTMLElement.${name}`) });
  }
  hookMethod(protoOf(win, 'Element'), 'getBoundingClientRect', (self) =>
    onMeasure(self, 'Element.getBoundingClientRect'),
  );

  // Firefox exposes style properties on CSSStyleProperties (CSS2Properties before), older
  // Chromium on CSSStyleDeclaration.
  const styles = ['CSSStyleProperties', 'CSS2Properties', 'CSSStyleDeclaration'];
  for (let i = 0; i < styles.length; i++) {
    const name = styles[i] as string;
    const proto = protoOf(win, name);
    hookAccessor(proto, 'fontFamily', {
      set: (_self, value) => {
        if (typeof value === 'string') report('css', fromFamilyList(value), `${name}.fontFamily`);
      },
    });
    hookAccessor(proto, 'font', {
      set: (_self, value) => {
        if (typeof value === 'string') report('css', fromShorthand(value), `${name}.font`);
      },
    });
  }
  hookMethod(protoOf(win, 'CSSStyleDeclaration'), 'setProperty', (_self, args) => {
    // Not destructured: that goes through the array iterator, which the page can replace.
    const property = arg(args, 0);
    const value = arg(args, 1);
    if (typeof property !== 'string' || typeof value !== 'string') return;
    if (property === 'font-family') {
      report('css', fromFamilyList(value), 'CSSStyleDeclaration.setProperty');
    } else if (property === 'font') {
      report('css', fromShorthand(value), 'CSSStyleDeclaration.setProperty');
    }
  });

  hookMethod(protoOf(win, 'FontFaceSet'), 'check', (_self, args) => {
    const font = arg(args, 0);
    if (typeof font === 'string') report('fontfaceset', fromShorthand(font), 'FontFaceSet.check');
  });

  const onLocalFonts = () =>
    rec.record('font.local-access', 'window.queryLocalFonts', {}, { fingerprinting: true });
  if (!hookMethod(win, 'queryLocalFonts', onLocalFonts)) {
    hookMethod(protoOf(win, 'Window'), 'queryLocalFonts', onLocalFonts);
  }
}
