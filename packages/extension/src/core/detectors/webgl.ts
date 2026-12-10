/**
 * GPU parameter reads: the unmasked WebGL vendor and renderer strings (through the
 * `WEBGL_debug_renderer_info` extension), bulk enumeration of extensions and shader precisions,
 * and WebGPU adapter information. The renderer string is the second most identifying signal in
 * Mozilla's measurement of commercial fingerprinting scripts (CCS 2026).
 */

import type { CompleteFinding, Confidence } from '../findings.ts';
import { str, uniqueSorted } from '../util.ts';
import { type DetectContext, eventsOf, makeFinding } from './common.ts';

/** Enumeration calls (extension list plus shader precision formats) that count on their own. */
const ENUMERATION_THRESHOLD = 6;

export function detectWebglParameters(ctx: DetectContext): CompleteFinding[] {
  const params = eventsOf(ctx, 'webgl.param');
  const debugExtension = eventsOf(ctx, 'webgl.extension');
  const enumeration = eventsOf(ctx, 'webgl.enumerate');
  const webgpu = eventsOf(ctx, 'webgpu.adapter-info');
  const paramNames = uniqueSorted(
    params.map((p) => str(p.event.data.param)).filter((p): p is string => p !== undefined),
  );
  const enumerated = enumeration.length >= ENUMERATION_THRESHOLD;
  if (paramNames.length === 0 && webgpu.length === 0 && !enumerated) return [];
  const confidence: Confidence =
    paramNames.length > 0 || webgpu.length > 0 ? 'high' : enumerated ? 'medium' : 'low';
  return [
    makeFinding(
      'webgl.parameters',
      confidence,
      {
        params: paramNames,
        debugExtension: debugExtension.length > 0,
        enumerationCalls: enumeration.length,
        webgpuAdapterInfo: webgpu.length > 0,
      },
      [...params, ...debugExtension, ...webgpu, ...(enumerated ? enumeration : [])],
    ),
  ];
}
