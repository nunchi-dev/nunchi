import type { Collector } from '../../core/types.js';
import { pointerCollector } from './pointer.js';
import { genericSensorsCollector, motionSensorsCollector } from './sensors.js';

export { type PointerRaw, pointerCollector } from './pointer.js';
export {
  type GenericSensorsRaw,
  genericSensorsCollector,
  type MotionSensorsRaw,
  motionSensorsCollector,
} from './sensors.js';

/**
 * Hardware and sensor signals that need no permission prompt (catalog H1–H3, registry category
 * `hardware`). The permission-gated items H4–H6 live in `consent/`.
 */
export const hardwareCollectors: readonly Collector[] = [
  motionSensorsCollector,
  genericSensorsCollector,
  pointerCollector,
];
