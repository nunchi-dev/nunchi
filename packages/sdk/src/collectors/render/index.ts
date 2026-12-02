import type { Collector } from '../../core/types.js';
import { canvas2dCollector } from './canvas.js';
import { domRectSvgCollector } from './domRect.js';
import { fontsCollector } from './fonts.js';
import { mathmlCollector } from './mathml.js';
import { textMetricsCollector } from './textMetrics.js';
import { webglParamsCollector } from './webgl.js';
import { webglImageCollector } from './webglImage.js';
import { webgpuCollector } from './webgpu.js';

export {
  type Canvas2dRaw,
  type CanvasCollectorOptions,
  type CanvasVariant,
  canvas2dCollector,
  createCanvasCollector,
} from './canvas.js';
export { installCanvasProbe } from './canvasProbe.js';
export { type DomRectSvgRaw, domRectSvgCollector } from './domRect.js';
export type { FpjsPreferences, MeasureProbeSet, OffsetProbeSet } from './fontLibraries.js';
export { type FontsRaw, fontsCollector } from './fonts.js';
export type { GpuTimingMethod, GpuTimingOptions, GpuTimingRaw } from './gpuTiming.js';
export { type MathmlRaw, mathmlCollector } from './mathml.js';
export { type TextMetricsRaw, textMetricsCollector } from './textMetrics.js';
export {
  type ExtensionConstant,
  type Webgl2Raw,
  type WebglParamsRaw,
  webglParamsCollector,
} from './webgl.js';
export { type WebglImageRaw, webglImageCollector } from './webglImage.js';
export { type WebgpuRaw, webgpuCollector } from './webgpu.js';

/**
 * Rendering collectors (catalog R1–R8) in registry order. render.gpu-timing (R9, T4 research) has
 * an interface only (gpuTiming.ts) and no collector yet.
 */
export const renderCollectors: readonly Collector[] = [
  canvas2dCollector,
  textMetricsCollector,
  domRectSvgCollector,
  fontsCollector,
  mathmlCollector,
  webglParamsCollector,
  webglImageCollector,
  webgpuCollector,
];
