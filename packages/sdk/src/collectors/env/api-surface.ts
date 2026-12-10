import { attempt, documentOf, ownNames } from '../../core/probe.js';
import { readProp } from '../../core/read.js';
import type { Collector } from '../../core/types.js';
import { API_PROBE_IDS, runApiProbes } from './api-probes.js';

/**
 * Raw API presence vector (registry: env.api-surface, catalog B9). Lists keep the engine's own
 * order, which is itself a signal. Getters are never invoked (no deprecation warnings).
 */
export interface ApiSurfaceRaw {
  /**
   * Own properties of the global object that hold a native function whose name starts with an
   * upper-case letter: Web IDL interfaces and built-in constructors. Page-defined globals are left
   * out because their source is not native.
   */
  readonly globalInterfaces: string[] | null;
  readonly navigatorPrototype: string[] | null;
  readonly elementPrototype: string[] | null;
  readonly htmlElementPrototype: string[] | null;
  readonly documentPrototype: string[] | null;
  /**
   * Standard property names of `getComputedStyle(document.documentElement)` in engine order. The
   * page's custom properties (`--*`, declared or registered with @property) are left out: they are
   * the site's, not the engine's.
   */
  readonly cssProperties: string[] | null;
  /**
   * Probe id → result for params.probes (W9 contract §2): `in:` membership, `css:` CSS.supports,
   * `str:` String(), `native:`, `truthy:`, `obj:`, `call:` and `intl:` checks; `null` when a
   * probe threw.
   */
  readonly probes: Record<string, unknown>;
}

const NATIVE = /\{\s*\[native code\]\s*\}\s*$/;

function globalInterfaces(scope: object): string[] | null {
  const names = ownNames(scope);
  if (!names) return null;
  const functionSource = Function.prototype.toString;
  const out: string[] = [];
  for (const name of names) {
    const first = name.charCodeAt(0);
    if (first < 65 || first > 90) continue; // A–Z
    const descriptor = attempt(() => Object.getOwnPropertyDescriptor(scope, name));
    const value = descriptor.ok ? descriptor.value?.value : undefined;
    if (typeof value !== 'function') continue;
    const source = attempt(() => functionSource.call(value));
    if (source.ok && NATIVE.test(source.value)) out.push(name);
  }
  return out;
}

function prototypeNames(scope: object, ctor: string): string[] | null {
  return ownNames(readProp(readProp(scope, ctor), 'prototype'));
}

function cssProperties(scope: object): string[] | null {
  const document = documentOf(scope);
  const getComputedStyle = readProp(scope, 'getComputedStyle');
  if (!document?.documentElement || typeof getComputedStyle !== 'function') return null;
  const result = attempt(() => {
    const style = (getComputedStyle as (e: Element) => CSSStyleDeclaration).call(
      scope,
      document.documentElement,
    );
    const names: string[] = [];
    for (let i = 0; i < style.length; i++) {
      const name = style.item(i);
      if (!name.startsWith('--')) names.push(name);
    }
    return names;
  });
  return result.ok ? result.value : null;
}

export const apiSurfaceCollector: Collector<ApiSurfaceRaw> = {
  id: 'env.api-surface',
  version: 1,
  tier: 'T1',
  stability: 'M',
  cost: 'cheap',
  contexts: ['window', 'worker'],
  timeoutMs: 1500,
  params: { probes: API_PROBE_IDS },
  async collect({ env }) {
    const scope = env.global;
    const navigator = readProp(scope, 'navigator');
    return {
      globalInterfaces: globalInterfaces(scope),
      navigatorPrototype: ownNames(navigator ? Object.getPrototypeOf(navigator) : null),
      elementPrototype: prototypeNames(scope, 'Element'),
      htmlElementPrototype: prototypeNames(scope, 'HTMLElement'),
      documentPrototype: prototypeNames(scope, 'Document'),
      cssProperties: cssProperties(scope),
      probes: runApiProbes(scope),
    };
  },
};
