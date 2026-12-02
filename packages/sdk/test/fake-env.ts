import type { CollectEnvironment } from '../src/core/types.js';

export interface FakeEnvironmentOptions {
  readonly isSecureContext?: boolean;
  readonly crossOriginIsolated?: boolean;
  readonly userActivation?: boolean;
  /** Milliseconds the fake clock advances on every now() call. */
  readonly tickMs?: number;
}

/** A deterministic environment: injected globals and a clock that advances by `tickMs`. */
export function fakeEnvironment(
  global: object,
  options: FakeEnvironmentOptions = {},
): CollectEnvironment {
  let clock = 0;
  const tick = options.tickMs ?? 5;
  return {
    global,
    now: () => {
      clock += tick;
      return clock;
    },
    isSecureContext: options.isSecureContext ?? true,
    crossOriginIsolated: options.crossOriginIsolated ?? false,
    userActivation: options.userActivation ?? false,
  };
}
