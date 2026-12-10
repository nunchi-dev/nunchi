import type { Collector } from '../../core/types.js';
import { contextConsistencyCollector } from './context-consistency.js';
import { errorsCollector } from './errors.js';
import { esFeaturesCollector } from './es-features.js';
import { lieDetectionCollector } from './lie-detection.js';
import { mathCollector } from './math.js';
import { microbenchCollector } from './microbench.js';
import { timersCollector } from './timers.js';
import { wasmCollector } from './wasm.js';

export { type ContextSnapshotRaw, contextConsistencyCollector } from './context-consistency.js';
export { type ErrorsRaw, errorsCollector } from './errors.js';
export { type EsFeaturesRaw, esFeaturesCollector } from './es-features.js';
export { type LieDetectionRaw, lieDetectionCollector } from './lie-detection.js';
export { type MathRaw, mathCollector } from './math.js';
export { type MicrobenchRaw, microbenchCollector } from './microbench.js';
export { type TimersRaw, timersCollector } from './timers.js';
export { type WasmRaw, wasmCollector } from './wasm.js';

/** JavaScript engine and runtime signals (catalog J1–J8, registry category `engine`). */
export const engineCollectors: readonly Collector[] = [
  mathCollector,
  errorsCollector,
  esFeaturesCollector,
  wasmCollector,
  timersCollector,
  microbenchCollector,
  contextConsistencyCollector,
  lieDetectionCollector,
];
