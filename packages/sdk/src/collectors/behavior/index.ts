import type { Collector } from '../../core/types.js';
import {
  keystrokeTimingCollector,
  pageActivityCollector,
  pointerDynamicsCollector,
  scrollCollector,
  touchCollector,
} from './streams.js';

export { BehaviorRecorder, keyClass, recorderFor } from './recorder.js';
export {
  EVENTS_MEDIA_TYPE,
  type KeystrokeTimingRaw,
  keystrokeTimingCollector,
  type PageActivityRaw,
  type PointerDynamicsRaw,
  pageActivityCollector,
  pointerDynamicsCollector,
  type ScrollRaw,
  scrollCollector,
  type TouchRaw,
  touchCollector,
} from './streams.js';

/**
 * Behavioural biometrics (catalog K1–K5, registry category `behavior`). Timing and key classes
 * only: key values are never stored (ADR 0004).
 */
export const behaviorCollectors: readonly Collector[] = [
  pointerDynamicsCollector,
  scrollCollector,
  keystrokeTimingCollector,
  touchCollector,
  pageActivityCollector,
];
