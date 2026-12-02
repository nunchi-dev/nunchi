import { finiteOrNull } from '../../core/probe.js';
import { readProp } from '../../core/read.js';
import type { Collector } from '../../core/types.js';

/** Raw hardware hints (registry: env.hardware, catalog B3). */
export interface HardwareRaw {
  /** Logical cores as reported; compare the window and worker records (J7). */
  readonly hardwareConcurrency: number | null;
  /** Bucketed device memory in GiB (Chromium). */
  readonly deviceMemory: number | null;
  readonly maxTouchPoints: number | null;
  /** `performance.memory.jsHeapSizeLimit` in bytes (Chromium): hints at 32/64-bit builds. */
  readonly jsHeapSizeLimit: number | null;
}

export const hardwareCollector: Collector<HardwareRaw> = {
  id: 'env.hardware',
  version: 1,
  tier: 'T1',
  stability: 'S',
  cost: 'cheap',
  contexts: ['window', 'worker'],
  timeoutMs: 250,
  phase: 't0',
  async collect({ env }) {
    const navigator = readProp(env.global, 'navigator');
    const memory = readProp(readProp(env.global, 'performance'), 'memory');
    return {
      hardwareConcurrency: finiteOrNull(readProp(navigator, 'hardwareConcurrency')),
      deviceMemory: finiteOrNull(readProp(navigator, 'deviceMemory')),
      maxTouchPoints: finiteOrNull(readProp(navigator, 'maxTouchPoints')),
      jsHeapSizeLimit: finiteOrNull(readProp(memory, 'jsHeapSizeLimit')),
    };
  },
};
