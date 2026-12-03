import { attempt, delay, finiteOrNull } from '../../core/probe.js';
import { asString, readProp } from '../../core/read.js';
import type { Collector, SignalError } from '../../core/types.js';

const MOTION_WINDOW_MS = 1500;
const MOTION_MAX_SAMPLES = 200;
export const MOTION_COLUMNS = [
  't',
  'accelerationX',
  'accelerationY',
  'accelerationZ',
  'gravityX',
  'gravityY',
  'gravityZ',
  'rotationAlpha',
  'rotationBeta',
  'rotationGamma',
  'interval',
] as const;
export const ORIENTATION_COLUMNS = ['t', 'alpha', 'beta', 'gamma', 'absolute'] as const;
const MOTION_MEDIA_TYPE = 'application/vnd.nunchi.events-f64le';

/** Raw device motion samples (registry: hw.motion-sensors, catalog H1). */
export interface MotionSensorsRaw {
  /**
   * iOS 13+ needs `DeviceMotionEvent.requestPermission()`, which prompts: then nothing is sampled
   * here (that would be T3).
   */
  readonly permissionRequired: boolean;
  /**
   * Whether the page's Permissions Policy allows the accelerometer and gyroscope that motion and
   * orientation events need; `null` without a policy API. When it does not, no listener is attached
   * (Chromium would log a policy violation and queue a report for each).
   */
  readonly policyAllowed: boolean | null;
  /**
   * Whether listeners were attached. Only touch or coarse-pointer devices carry motion sensors;
   * on others nothing is sampled (Firefox also warns about every motion listener on desktop).
   */
  readonly sampled: boolean;
  readonly motionColumns: readonly string[];
  readonly motionSamples: number;
  readonly motion: string | null;
  readonly orientationColumns: readonly string[];
  readonly orientationSamples: number;
  readonly orientation: string | null;
}

const n = (value: unknown) => (typeof value === 'number' ? value : Number.NaN);

/** Phones, tablets and 2-in-1s: the devices that have motion sensors. */
function touchDevice(scope: object): boolean {
  const touchPoints = readProp(readProp(scope, 'navigator'), 'maxTouchPoints');
  if (typeof touchPoints === 'number' && touchPoints > 0) return true;
  const matchMedia = readProp(scope, 'matchMedia');
  if (typeof matchMedia !== 'function') return false;
  const coarse = attempt(
    () =>
      (matchMedia as (q: string) => MediaQueryList).call(scope, '(any-pointer: coarse)').matches,
  );
  return coarse.ok && coarse.value;
}

function pack(rows: number[][], columns: number): Uint8Array {
  const out = new Float64Array(rows.length * columns);
  rows.forEach((row, r) => {
    for (let c = 0; c < columns; c++) out[r * columns + c] = row[c] ?? Number.NaN;
  });
  return new Uint8Array(out.buffer);
}

export const motionSensorsCollector: Collector<MotionSensorsRaw> = {
  id: 'hw.motion-sensors',
  version: 1,
  tier: 'T2',
  stability: 'S',
  cost: 'medium',
  contexts: ['window'],
  requires: { secureContext: true, userActivation: true },
  timeoutMs: 3000,
  params: { windowMs: MOTION_WINDOW_MS, maxSamples: MOTION_MAX_SAMPLES },
  supports: (env) => typeof readProp(env.global, 'DeviceMotionEvent') === 'function',
  async collect({ env, signal, attachBlob }) {
    const scope = env.global as Window;
    const permissionRequired =
      typeof readProp(readProp(scope, 'DeviceMotionEvent'), 'requestPermission') === 'function';
    const motion: number[][] = [];
    const orientation: number[][] = [];
    const policyAllowed = policyAllows(scope, ['accelerometer', 'gyroscope']);
    const sampled = !permissionRequired && policyAllowed !== false && touchDevice(scope);
    if (sampled) {
      const onMotion = (event: Event) => {
        const e = event as DeviceMotionEvent;
        if (motion.length >= MOTION_MAX_SAMPLES) return;
        motion.push([
          e.timeStamp,
          n(e.acceleration?.x),
          n(e.acceleration?.y),
          n(e.acceleration?.z),
          n(e.accelerationIncludingGravity?.x),
          n(e.accelerationIncludingGravity?.y),
          n(e.accelerationIncludingGravity?.z),
          n(e.rotationRate?.alpha),
          n(e.rotationRate?.beta),
          n(e.rotationRate?.gamma),
          n(e.interval),
        ]);
      };
      const onOrientation = (event: Event) => {
        const e = event as DeviceOrientationEvent;
        if (orientation.length >= MOTION_MAX_SAMPLES) return;
        orientation.push([e.timeStamp, n(e.alpha), n(e.beta), n(e.gamma), e.absolute ? 1 : 0]);
      };
      scope.addEventListener('devicemotion', onMotion, { passive: true });
      scope.addEventListener('deviceorientation', onOrientation, { passive: true });
      try {
        await delay(MOTION_WINDOW_MS, signal);
      } finally {
        scope.removeEventListener('devicemotion', onMotion);
        scope.removeEventListener('deviceorientation', onOrientation);
      }
    }
    return {
      permissionRequired,
      policyAllowed,
      sampled,
      motionColumns: MOTION_COLUMNS,
      motionSamples: motion.length,
      motion:
        motion.length > 0
          ? await attachBlob({
              mediaType: MOTION_MEDIA_TYPE,
              data: pack(motion, MOTION_COLUMNS.length),
            })
          : null,
      orientationColumns: ORIENTATION_COLUMNS,
      orientationSamples: orientation.length,
      orientation:
        orientation.length > 0
          ? await attachBlob({
              mediaType: MOTION_MEDIA_TYPE,
              data: pack(orientation, ORIENTATION_COLUMNS.length),
            })
          : null,
    };
  },
};

/** Generic Sensor classes; those in STARTABLE are started briefly to observe their rate. */
const SENSORS = [
  'Accelerometer',
  'LinearAccelerationSensor',
  'GravitySensor',
  'Gyroscope',
  'AbsoluteOrientationSensor',
  'RelativeOrientationSensor',
  'Magnetometer',
  'AmbientLightSensor',
] as const;
const STARTABLE = new Set<string>([
  'Accelerometer',
  'LinearAccelerationSensor',
  'GravitySensor',
  'Gyroscope',
  'AbsoluteOrientationSensor',
  'RelativeOrientationSensor',
]);
/**
 * Permissions Policy features each started sensor needs (Generic Sensor specifications). A sensor
 * the document's policy disallows is not constructed: Chromium would log a violation as a console
 * error and queue a permissions-policy-violation report for every attempt.
 */
const POLICY_FEATURES: Readonly<Record<string, readonly string[]>> = {
  Accelerometer: ['accelerometer'],
  LinearAccelerationSensor: ['accelerometer'],
  GravitySensor: ['accelerometer'],
  Gyroscope: ['gyroscope'],
  AbsoluteOrientationSensor: ['accelerometer', 'gyroscope', 'magnetometer'],
  RelativeOrientationSensor: ['accelerometer', 'gyroscope'],
};
const SENSOR_WINDOW_MS = 300;
const REQUESTED_HZ = 60;

export interface SensorProbe {
  readonly sensor: string;
  readonly present: boolean;
  /**
   * Whether the document's Permissions Policy allows every feature the sensor needs; `null` for a
   * sensor that is not started or without a policy API. A disallowed sensor is not constructed.
   */
  readonly policyAllowed: boolean | null;
  /** Readings per second observed while started; `null` when not started or no reading. */
  readonly observedHz: number | null;
  /** The sensor's error event (NotReadableError without hardware) or constructor error. */
  readonly error: SignalError | null;
}

/** Raw Generic Sensor availability (registry: hw.generic-sensors, catalog H2). */
export interface GenericSensorsRaw {
  readonly sensors: SensorProbe[];
}

interface SensorLike extends EventTarget {
  start(): void;
  stop(): void;
}

/**
 * Whether the Permissions Policy of the document allows every feature in `features`, through
 * `document.permissionsPolicy` or Chromium's `document.featurePolicy`; `null` without either.
 * Querying the policy logs nothing and queues no report.
 */
function policyAllows(scope: object, features: readonly string[]): boolean | null {
  const document = readProp(scope, 'document');
  const policy = readProp(document, 'permissionsPolicy') ?? readProp(document, 'featurePolicy');
  const allowsFeature = readProp(policy, 'allowsFeature');
  if (typeof allowsFeature !== 'function') return null;
  const allowed = attempt(() =>
    features.every((feature) => allowsFeature.call(policy, feature) === true),
  );
  return allowed.ok ? allowed.value : null;
}

async function probeSensor(scope: object, name: string, signal: AbortSignal): Promise<SensorProbe> {
  const Ctor = readProp(scope, name) as (new (options: object) => SensorLike) | undefined;
  const probe = (
    present: boolean,
    policyAllowed: boolean | null = null,
    error: SignalError | null = null,
  ): SensorProbe => ({ sensor: name, present, policyAllowed, observedHz: null, error });
  if (typeof Ctor !== 'function') return probe(false);
  if (!STARTABLE.has(name)) return probe(true);
  const policyAllowed = policyAllows(scope, POLICY_FEATURES[name] ?? []);
  if (policyAllowed === false) return probe(true, false);
  const created = attempt(() => new Ctor({ frequency: REQUESTED_HZ }));
  if (!created.ok) return probe(true, policyAllowed, created.error);
  const sensor = created.value;
  let readings = 0;
  let error: SignalError | null = null;
  const onReading = () => {
    readings += 1;
  };
  const onError = (event: Event) => {
    const inner = readProp(event, 'error');
    error = {
      name: asString(readProp(inner, 'name')) ?? 'Error',
      message: asString(readProp(inner, 'message')) ?? '',
    };
  };
  sensor.addEventListener('reading', onReading);
  sensor.addEventListener('error', onError);
  try {
    sensor.start();
    await delay(SENSOR_WINDOW_MS, signal).catch(() => undefined);
  } catch (thrown) {
    const failed = attempt(() => {
      throw thrown;
    });
    if (!failed.ok) error = failed.error;
  } finally {
    attempt(() => sensor.stop());
    sensor.removeEventListener('reading', onReading);
    sensor.removeEventListener('error', onError);
  }
  return {
    sensor: name,
    present: true,
    policyAllowed,
    observedHz: readings > 0 ? finiteOrNull((readings * 1000) / SENSOR_WINDOW_MS) : null,
    error,
  };
}

export const genericSensorsCollector: Collector<GenericSensorsRaw> = {
  id: 'hw.generic-sensors',
  version: 1,
  tier: 'T1',
  stability: 'S',
  cost: 'cheap',
  contexts: ['window'],
  requires: { secureContext: true },
  timeoutMs: 1500,
  params: {
    sensors: [...SENSORS],
    started: [...STARTABLE],
    windowMs: SENSOR_WINDOW_MS,
    frequencyHz: REQUESTED_HZ,
  },
  async collect({ env, signal }) {
    const sensors = await Promise.all(SENSORS.map((name) => probeSensor(env.global, name, signal)));
    return { sensors };
  },
};
