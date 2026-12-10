import { attempt } from '../../core/probe.js';
import { readProp } from '../../core/read.js';
import type { Collector } from '../../core/types.js';

type Probe = (scope: object) => boolean;

const has =
  (...path: string[]): Probe =>
  (scope) => {
    let target: unknown = scope;
    for (const key of path) {
      target = readProp(target, key);
      if (target === undefined || target === null) return false;
    }
    return true;
  };

const regExp =
  (source: string, flags = ''): Probe =>
  (scope) => {
    const Ctor = readProp(scope, 'RegExp') as RegExpConstructor;
    return attempt(() => new Ctor(source, flags)).ok;
  };

/**
 * Built-in features by name; presence dates the engine. Syntax-only features are not probed:
 * that would need `eval`, which a Content-Security-Policy may block (and report).
 */
const FEATURES: ReadonlyArray<readonly [string, Probe]> = [
  ['Array.prototype.at', has('Array', 'prototype', 'at')],
  ['Array.prototype.findLast', has('Array', 'prototype', 'findLast')],
  ['Array.prototype.toSorted', has('Array', 'prototype', 'toSorted')],
  ['Array.fromAsync', has('Array', 'fromAsync')],
  ['ArrayBuffer.prototype.transfer', has('ArrayBuffer', 'prototype', 'transfer')],
  ['ArrayBuffer.prototype.resize', has('ArrayBuffer', 'prototype', 'resize')],
  ['Atomics.waitAsync', has('Atomics', 'waitAsync')],
  ['Atomics.pause', has('Atomics', 'pause')],
  ['AsyncDisposableStack', has('AsyncDisposableStack')],
  ['DisposableStack', has('DisposableStack')],
  ['Error.captureStackTrace', has('Error', 'captureStackTrace')],
  ['Error.isError', has('Error', 'isError')],
  ['FinalizationRegistry', has('FinalizationRegistry')],
  ['Float16Array', has('Float16Array')],
  ['Intl.DurationFormat', has('Intl', 'DurationFormat')],
  ['Intl.Locale.prototype.getWeekInfo', has('Intl', 'Locale', 'prototype', 'getWeekInfo')],
  ['Intl.Segmenter', has('Intl', 'Segmenter')],
  ['Iterator', has('Iterator')],
  ['Iterator.concat', has('Iterator', 'concat')],
  ['Iterator.prototype.map', has('Iterator', 'prototype', 'map')],
  ['JSON.rawJSON', has('JSON', 'rawJSON')],
  ['Map.groupBy', has('Map', 'groupBy')],
  ['Math.f16round', has('Math', 'f16round')],
  ['Math.sumPrecise', has('Math', 'sumPrecise')],
  ['Object.groupBy', has('Object', 'groupBy')],
  ['Object.hasOwn', has('Object', 'hasOwn')],
  ['Promise.try', has('Promise', 'try')],
  ['Promise.withResolvers', has('Promise', 'withResolvers')],
  ['RegExp.escape', has('RegExp', 'escape')],
  ['RegExp flag v', regExp('[\\p{L}--[a-z]]', 'v')],
  ['RegExp modifiers', regExp('(?i:a)')],
  ['RegExp duplicate named groups', regExp('(?<a>x)|(?<a>y)')],
  ['Set.prototype.union', has('Set', 'prototype', 'union')],
  ['String.prototype.isWellFormed', has('String', 'prototype', 'isWellFormed')],
  ['Symbol.dispose', has('Symbol', 'dispose')],
  ['Temporal', has('Temporal')],
  ['Uint8Array.fromBase64', has('Uint8Array', 'fromBase64')],
  ['Uint8Array.prototype.toHex', has('Uint8Array', 'prototype', 'toHex')],
  ['WeakRef', has('WeakRef')],
  ['structuredClone', has('structuredClone')],
  ['ShadowRealm', has('ShadowRealm')],
];

/** Raw ECMAScript feature presence (registry: engine.es-features, catalog J3). */
export interface EsFeaturesRaw {
  /** Features from params.features that are present. */
  readonly present: string[];
}

export const esFeaturesCollector: Collector<EsFeaturesRaw> = {
  id: 'engine.es-features',
  version: 1,
  tier: 'T1',
  stability: 'M',
  cost: 'cheap',
  contexts: ['window', 'worker'],
  timeoutMs: 250,
  phase: 't0',
  params: { features: FEATURES.map(([name]) => name) },
  async collect({ env }) {
    const present = FEATURES.filter(([, probe]) => {
      const result = attempt(() => probe(env.global));
      return result.ok && result.value;
    }).map(([name]) => name);
    return { present };
  },
};
