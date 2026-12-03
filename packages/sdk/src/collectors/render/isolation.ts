import { readProp } from '../../core/read.js';

/**
 * A hidden, style-isolated measuring area attached to the document. The host resets every
 * inherited property (`all: initial`), so page CSS cannot change measurements, while user font
 * settings and zoom still apply (they are part of the signal). Always `remove()` it in a `finally`.
 */
export interface MeasuringArea {
  readonly document: Document;
  /** Where measured content goes: a closed shadow root when supported, otherwise the host. */
  readonly root: ShadowRoot | HTMLElement;
  /** Top-left corner of the host; element rects are reported relative to it. */
  origin(): DOMRect;
  remove(): void;
}

export function hasDocument(global: object): boolean {
  const doc = readProp(global, 'document');
  return typeof readProp(doc, 'createElement') === 'function' && readProp(doc, 'body') !== null;
}

/**
 * The host is wide (4000px by default, as FingerprintJS's font-preference frame) and stays in the
 * page across the yields of a chunked probe, so it sits inside a zero-size, fixed, clipping
 * wrapper: its box can never add to the page's scrollable overflow, so no scrollbar appears and
 * nothing in the page moves while the area exists (plan §7.5). Layout inside the wrapper is
 * unaffected: measurements are the same as in an unclipped host.
 */
export function createMeasuringArea(global: object, width = 4000): MeasuringArea | null {
  const doc = readProp(global, 'document') as Document | undefined;
  const parent = doc?.body ?? doc?.documentElement;
  if (!doc || !parent) return null;
  const clip = doc.createElement('div');
  clip.setAttribute('aria-hidden', 'true');
  clip.style.cssText = [
    'all: initial',
    'display: block',
    'position: fixed',
    'left: 0',
    'top: 0',
    'width: 0',
    'height: 0',
    'overflow: hidden',
    'visibility: hidden',
    'pointer-events: none',
    'contain: strict',
  ].join('; ');
  const host = doc.createElement('div');
  host.style.cssText = [
    'all: initial',
    'display: block',
    'position: absolute',
    'left: 0',
    'top: 0',
    `width: ${width}px`,
    'visibility: hidden',
    'pointer-events: none',
    'contain: layout style',
    '-webkit-text-size-adjust: none',
    'text-size-adjust: none',
  ].join('; ');
  const root =
    typeof host.attachShadow === 'function' ? host.attachShadow({ mode: 'closed' }) : host;
  clip.appendChild(host);
  parent.appendChild(clip);
  return {
    document: doc,
    root,
    origin: () => host.getBoundingClientRect(),
    remove: () => clip.remove(),
  };
}

export type RectTuple = readonly [x: number, y: number, width: number, height: number];

/** A rect relative to the area's origin, as `[x, y, width, height]` in CSS pixels. */
export function relativeRect(rect: DOMRectReadOnly, origin: DOMRectReadOnly): RectTuple {
  return [rect.x - origin.x, rect.y - origin.y, rect.width, rect.height];
}
