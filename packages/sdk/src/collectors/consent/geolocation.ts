import { finiteOrNull } from '../../core/probe.js';
import { readProp } from '../../core/read.js';
import type { Collector } from '../../core/types.js';

const OPTIONS = { enableHighAccuracy: false, maximumAge: 0, timeout: 20_000 };

/** Raw geolocation (registry: hw.geolocation, catalog H6). T3: prompts. */
export interface GeolocationRaw {
  readonly latitude: number | null;
  readonly longitude: number | null;
  /** Metres (95% confidence radius). */
  readonly accuracy: number | null;
  readonly altitude: number | null;
  readonly altitudeAccuracy: number | null;
  readonly heading: number | null;
  readonly speed: number | null;
  /** Epoch milliseconds of the fix. */
  readonly timestamp: number | null;
}

/** `getCurrentPosition` runs only after the visitor granted geolocation consent. */
export const geolocationCollector: Collector<GeolocationRaw> = {
  id: 'hw.geolocation',
  version: 1,
  tier: 'T3',
  stability: 'V',
  cost: 'cheap',
  contexts: ['window'],
  requires: { secureContext: true, permission: ['geolocation'] },
  timeoutMs: 30_000,
  params: OPTIONS,
  supports: (env) =>
    typeof readProp(
      readProp(readProp(env.global, 'navigator'), 'geolocation'),
      'getCurrentPosition',
    ) === 'function',
  async collect({ env }) {
    const geolocation = readProp(readProp(env.global, 'navigator'), 'geolocation') as Geolocation;
    const position = await new Promise<GeolocationPosition>((resolve, reject) =>
      geolocation.getCurrentPosition(
        resolve,
        (error) =>
          reject(
            Object.assign(new Error(error.message), {
              name:
                ['', 'PermissionDenied', 'PositionUnavailable', 'Timeout'][error.code] ?? 'Error',
            }),
          ),
        OPTIONS,
      ),
    );
    const coords = position.coords;
    return {
      latitude: finiteOrNull(coords.latitude),
      longitude: finiteOrNull(coords.longitude),
      accuracy: finiteOrNull(coords.accuracy),
      altitude: finiteOrNull(coords.altitude),
      altitudeAccuracy: finiteOrNull(coords.altitudeAccuracy),
      heading: finiteOrNull(coords.heading),
      speed: finiteOrNull(coords.speed),
      timestamp: finiteOrNull(position.timestamp),
    };
  },
};
