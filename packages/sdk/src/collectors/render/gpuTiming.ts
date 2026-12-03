/**
 * render.gpu-timing (catalog R9): tier T4, registry status `research`. Interface only. The
 * collector is deferred to plan phase P5 because DrawnApart, AtomicIncrement and LockedApart need
 * seconds of measurement, enrollment data and a trained classifier (research/gpu-webgpu-timing.md).
 * These types fix the raw shape early so that ingest, storage and replay can plan for it.
 */

export type GpuTimingMethod =
  /** WebGL2 vertex-shader stall per execution unit (Laor et al., NDSS 2022). */
  | 'drawnapart-webgl2'
  /** WebGPU compute atomic scheduling (Hohentanner et al., WiSec 2025). */
  | 'atomic-increment-webgpu'
  /** WebGPU thread contention (LockedApart, 2025 poster; source not yet verified). */
  | 'locked-apart-webgpu';

export type GpuTimer = 'performance.now' | 'disjoint-timer-query' | 'timestamp-query';

export interface GpuTimingOptions {
  readonly methods: readonly GpuTimingMethod[];
  /** Iterations per trace (DrawnApart uses 1,024). */
  readonly iterations: number;
  /** Hard budget for the whole collection; research mode only. */
  readonly maxDurationMs: number;
}

export interface GpuTimingTrace {
  readonly method: GpuTimingMethod;
  readonly iterations: number;
  readonly timer: GpuTimer;
  /** Measured timer resolution in milliseconds. */
  readonly timerResolutionMs: number | null;
  /** Per-iteration durations in milliseconds as an `application/vnd.nunchi.f32le` blob. */
  readonly samplesSha256: string;
}

/** Planned raw value of render.gpu-timing. */
export interface GpuTimingRaw {
  readonly traces: readonly GpuTimingTrace[];
  readonly crossOriginIsolated: boolean;
  /** Battery and power hints that shift GPU clocks, when observable. */
  readonly charging: boolean | null;
  readonly durationMs: number;
}
