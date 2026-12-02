import { SIGNAL_IDS } from '../generated/signals.js';
import type { Collector, SignalId } from './types.js';

const REGISTRY_INDEX: ReadonlyMap<SignalId, number> = new Map(
  SIGNAL_IDS.map((id, index) => [id, index]),
);

/** Position of a signal in registry/signals.yaml; unknown ids sort last. */
export function registryIndex(id: SignalId): number {
  return REGISTRY_INDEX.get(id) ?? Number.MAX_SAFE_INTEGER;
}

/**
 * Returns the collectors sorted by registry order, so that the merged list (and every payload
 * built from it) is deterministic no matter in which order the category arrays are spread.
 */
export function inRegistryOrder(collectors: readonly Collector[]): readonly Collector[] {
  return [...collectors].sort((a, b) => registryIndex(a.id) - registryIndex(b.id));
}
