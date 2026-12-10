import { readProp } from './read.js';
import type { CollectEnvironment } from './types.js';

/**
 * Builds a CollectEnvironment for a global scope (window, worker or iframe; the current one by
 * default). `userActivation` is a snapshot: build a new environment after an interaction.
 */
export function currentEnvironment(scope: object = globalThis): CollectEnvironment {
  const performance = readProp(scope, 'performance');
  const performanceNow = readProp(performance, 'now');
  const now =
    typeof performanceNow === 'function'
      ? () => (performanceNow as () => number).call(performance)
      : () => Date.now();
  const userActivation = readProp(readProp(scope, 'navigator'), 'userActivation');
  return {
    global: scope,
    now,
    isSecureContext: readProp(scope, 'isSecureContext') === true,
    crossOriginIsolated: readProp(scope, 'crossOriginIsolated') === true,
    userActivation: readProp(userActivation, 'hasBeenActive') === true,
  };
}
