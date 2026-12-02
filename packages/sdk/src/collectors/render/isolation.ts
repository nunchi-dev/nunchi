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

export function createMeasuringArea(global: object, width = 4000): MeasuringArea | null {
  const doc = readProp(global, 'document') as Document | undefined;
  const parent = doc?.body ?? doc?.documentElement;
  if (!doc || !parent) return null;
  const host = doc.createElement('div');
  host.setAttribute('aria-hidden', 'true');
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
  parent.appendChild(host);
  return {
    document: doc,
    root,
    origin: () => host.getBoundingClientRect(),
    remove: () => host.remove(),
  };
}

export type RectTuple = readonly [x: number, y: number, width: number, height: number];

/** A rect relative to the area's origin, as `[x, y, width, height]` in CSS pixels. */
export function relativeRect(rect: DOMRectReadOnly, origin: DOMRectReadOnly): RectTuple {
  return [rect.x - origin.x, rect.y - origin.y, rect.width, rect.height];
}
