// Runs the SDK's collectors in one execution context, for the window harness and the worker.

import { payloadBlobs } from './blobs.js';

/**
 * Runs every collector of the SDK build, one after another.
 *
 * A page runs them side by side, where the work of one delays the timers and events of another: on
 * a slow machine, rendering outlasts the 300 ms that hw.generic-sensors waits for an event. Alone,
 * a collector sees the same on a slow machine as on a fast one, so golden fixtures hold on both.
 */
export async function runCollectors(sdk, context, consentTier) {
  const startedAt = new Date().toISOString();
  const options = { env: sdk.currentEnvironment(), context, consentTier };
  const signals = [];
  const skipped = [];
  const blobs = [];
  for (const collector of sdk.collectors) {
    const report = await sdk.runCollectors([collector], options);
    signals.push(...report.results);
    skipped.push(...report.skipped);
    blobs.push(...payloadBlobs(report));
  }
  return {
    ctx: context,
    registryVersion: sdk.REGISTRY_VERSION,
    startedAt,
    finishedAt: new Date().toISOString(),
    signals,
    skipped,
    blobs,
  };
}
