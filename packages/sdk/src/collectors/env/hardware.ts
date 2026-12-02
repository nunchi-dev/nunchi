import { finiteOrNull } from '../../core/probe.js';
import { readProp } from '../../core/read.js';
import type { Collector } from '../../core/types.js';

const asNumberOrString = (value: unknown): number | string | null =>
  (typeof value === 'number' && Number.isFinite(value)) || typeof value === 'string' ? value : null;

/** Raw hardware hints (registry: env.hardware, catalog B3). */
export interface HardwareRaw {
  /** Logical cores as returned (a number, or a string where spoofed); compare with workers (J7). */
  readonly hardwareConcurrency: number | string | null;
  /** Bucketed device memory in GiB (Chromium). */
  readonly deviceMemory: number | null;
  readonly maxTouchPoints: number | null;
  /** Legacy `navigator.msMaxTouchPoints` (old Edge and IE). */
  readonly msMaxTouchPoints: number | null;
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
      hardwareConcurrency: asNumberOrString(readProp(navigator, 'hardwareConcurrency')),
      deviceMemory: finiteOrNull(readProp(navigator, 'deviceMemory')),
      maxTouchPoints: finiteOrNull(readProp(navigator, 'maxTouchPoints')),
      msMaxTouchPoints: finiteOrNull(readProp(navigator, 'msMaxTouchPoints')),
      jsHeapSizeLimit: finiteOrNull(readProp(memory, 'jsHeapSizeLimit')),
    };
  },
};
