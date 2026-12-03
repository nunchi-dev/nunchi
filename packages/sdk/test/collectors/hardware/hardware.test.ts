import { describe, expect, it } from 'vitest';
import { deviceListCollector } from '../../../src/collectors/consent/device-list.js';
import { geolocationCollector } from '../../../src/collectors/consent/geolocation.js';
import { screenDetailsCollector } from '../../../src/collectors/consent/screen-details.js';
import {
  genericSensorsCollector,
  motionSensorsCollector,
} from '../../../src/collectors/hardware/sensors.js';
import { skipReason } from '../../../src/core/runner.js';
import { runSchedule } from '../../../src/core/scheduler.js';
import { fakeContext, fakeEnvironment } from '../../fake-env.js';

describe('hw.motion-sensors', () => {
  it('samples nothing where reading motion needs a permission prompt (iOS)', async () => {
    const target = new EventTarget();
    Object.assign(target, {
      DeviceMotionEvent: { requestPermission: () => Promise.resolve('granted') },
    });
    const raw = await motionSensorsCollector.collect(fakeContext(target, { consentTier: 'T2' }));
    expect(raw).toMatchObject({
      permissionRequired: true,
      sampled: false,
      motionSamples: 0,
      motion: null,
    });
  });

  it('does not listen on devices without touch input', async () => {
    const target = new EventTarget();
    let added = 0;
    const listen = target.addEventListener.bind(target);
    Object.assign(target, {
      DeviceMotionEvent: class {},
      navigator: { maxTouchPoints: 0 },
      matchMedia: () => ({ matches: false }),
      addEventListener: (...args: Parameters<EventTarget['addEventListener']>) => {
        added += 1;
        listen(...args);
      },
    });
    const raw = await motionSensorsCollector.collect(fakeContext(target, { consentTier: 'T2' }));
    expect(raw).toMatchObject({ permissionRequired: false, sampled: false, motionSamples: 0 });
    expect(added).toBe(0);
  });

  it('attaches no listener where the Permissions Policy disallows the motion sensors', async () => {
    // Review finding sdk-engine-hw-storage-r2-1: each listener made Chromium log a policy
    // violation and queue a report on hardened pages.
    const target = new EventTarget();
    let added = 0;
    const listen = target.addEventListener.bind(target);
    Object.assign(target, {
      DeviceMotionEvent: class {},
      navigator: { maxTouchPoints: 5 },
      matchMedia: () => ({ matches: true }),
      document: { featurePolicy: { allowsFeature: (feature: string) => feature !== 'gyroscope' } },
      addEventListener: (...args: Parameters<EventTarget['addEventListener']>) => {
        added += 1;
        listen(...args);
      },
    });
    const raw = await motionSensorsCollector.collect(fakeContext(target, { consentTier: 'T2' }));
    expect(raw).toMatchObject({ policyAllowed: false, sampled: false, motionSamples: 0 });
    expect(added).toBe(0);
  });

  it('needs user activation before it runs', () => {
    const options = {
      env: fakeEnvironment({ DeviceMotionEvent: class {} }),
      context: 'window' as const,
      consentTier: 'T2' as const,
    };
    expect(skipReason(motionSensorsCollector, options)).toBe('user-activation');
  });

  it('is deferred to the interaction phase at page load, not skipped', async () => {
    // Review finding sdk-engine-hw-storage-3: the main run checked the activation requirement
    // before it set the interaction phase aside, so the collector never ran.
    const report = await runSchedule([motionSensorsCollector], {
      env: fakeEnvironment({ DeviceMotionEvent: class {} }),
      context: 'window',
      consentTier: 'T2',
    });
    expect(report.deferred.map((c) => c.id)).toEqual(['hw.motion-sensors']);
    expect(report.skipped).toEqual([]);
  });
});

describe('hw.generic-sensors', () => {
  it('reports presence, errors and observed rates, and stops every sensor', async () => {
    const stopped: string[] = [];
    const make = (name: string, behaviour: 'error' | 'readings') =>
      class extends EventTarget {
        start() {
          setTimeout(() => {
            if (behaviour === 'error') {
              const event = Object.assign(new Event('error'), {
                error: { name: 'NotReadableError', message: 'Could not connect to a sensor' },
              });
              this.dispatchEvent(event);
            } else {
              for (let i = 0; i < 3; i++) this.dispatchEvent(new Event('reading'));
            }
          }, 0);
        }
        stop() {
          stopped.push(name);
        }
      };
    const raw = await genericSensorsCollector.collect(
      fakeContext({ Accelerometer: make('acc', 'error'), Gyroscope: make('gyro', 'readings') }),
    );
    const byName = new Map(raw.sensors.map((s) => [s.sensor, s]));
    expect(byName.get('Accelerometer')).toMatchObject({
      present: true,
      observedHz: null,
      error: { name: 'NotReadableError', message: 'Could not connect to a sensor' },
    });
    expect(byName.get('Gyroscope')).toMatchObject({ present: true, observedHz: 10, error: null });
    expect(byName.get('Magnetometer')).toMatchObject({ present: false });
    expect(stopped.sort()).toEqual(['acc', 'gyro']);
  });

  // Review finding sdk-engine-hw-storage-6: constructing a sensor that the page's Permissions Policy
  // disallows logs a violation as a console error and queues a report in Chromium.
  const sensorClasses = (constructed: string[]) =>
    Object.fromEntries(
      [
        'Accelerometer',
        'LinearAccelerationSensor',
        'GravitySensor',
        'Gyroscope',
        'AbsoluteOrientationSensor',
        'RelativeOrientationSensor',
        'Magnetometer',
      ].map((name) => [
        name,
        class extends EventTarget {
          constructor() {
            super();
            constructed.push(name);
          }
          start() {}
          stop() {}
        },
      ]),
    );

  it('constructs no sensor that the Permissions Policy disallows', async () => {
    const constructed: string[] = [];
    const asked: string[] = [];
    const featurePolicy = {
      allowsFeature(feature: string) {
        asked.push(feature);
        return feature !== 'accelerometer';
      },
    };
    const raw = await genericSensorsCollector.collect(
      fakeContext({ ...sensorClasses(constructed), document: { featurePolicy } }),
    );
    expect(constructed).toEqual(['Gyroscope']);
    expect(raw.sensors.map((s) => [s.sensor, s.present, s.policyAllowed, s.error])).toEqual([
      ['Accelerometer', true, false, null],
      ['LinearAccelerationSensor', true, false, null],
      ['GravitySensor', true, false, null],
      ['Gyroscope', true, true, null],
      ['AbsoluteOrientationSensor', true, false, null],
      ['RelativeOrientationSensor', true, false, null],
      // Not started, so not constructed and not checked.
      ['Magnetometer', true, null, null],
      ['AmbientLightSensor', false, null, null],
    ]);
    expect(new Set(asked)).toEqual(new Set(['accelerometer', 'gyroscope']));
  });

  it('prefers document.permissionsPolicy and starts sensors without a policy API', async () => {
    const constructed: string[] = [];
    const permissionsPolicy = { allowsFeature: () => true };
    const featurePolicy = { allowsFeature: () => false };
    const allowed = await genericSensorsCollector.collect(
      fakeContext({
        ...sensorClasses(constructed),
        document: { permissionsPolicy, featurePolicy },
      }),
    );
    expect(allowed.sensors.filter((s) => s.policyAllowed === true)).toHaveLength(6);
    expect(constructed).toHaveLength(6);

    constructed.length = 0;
    const unknown = await genericSensorsCollector.collect(
      fakeContext({ ...sensorClasses(constructed), document: {} }),
    );
    expect(unknown.sensors.every((s) => s.policyAllowed === null)).toBe(true);
    expect(constructed).toHaveLength(6);
  });
});

describe('consent collectors (T3)', () => {
  const base = (grantedPermissions: string[]) => ({
    env: fakeEnvironment({
      getScreenDetails: () => undefined,
      navigator: { geolocation: { getCurrentPosition() {} } },
    }),
    context: 'window' as const,
    consentTier: 'T3' as const,
    grantedPermissions,
  });

  it('never run without the matching consent', () => {
    expect(skipReason(geolocationCollector, { ...base([]), consentTier: 'T1' })).toBe('consent');
    expect(skipReason(geolocationCollector, base([]))).toBe('permission');
    expect(skipReason(geolocationCollector, base(['geolocation']))).toBeNull();
    expect(skipReason(screenDetailsCollector, base(['geolocation']))).toBe('permission');
    expect(skipReason(deviceListCollector, base(['camera']))).toBe('permission');
  });

  it('read the position once consented', async () => {
    const raw = await geolocationCollector.collect(
      fakeContext({
        navigator: {
          geolocation: {
            getCurrentPosition(success: (p: unknown) => void) {
              success({
                coords: { latitude: 37.5, longitude: 127, accuracy: 20, altitude: null },
                timestamp: 1_700_000_000_000,
              });
            },
          },
        },
      }),
    );
    expect(raw).toMatchObject({ latitude: 37.5, longitude: 127, accuracy: 20, altitude: null });
  });

  it('turn a denied position into an error named after the code', async () => {
    const denied = geolocationCollector.collect(
      fakeContext({
        navigator: {
          geolocation: {
            getCurrentPosition(_: unknown, failure: (e: unknown) => void) {
              failure({ code: 1, message: 'User denied Geolocation' });
            },
          },
        },
      }),
    );
    await expect(denied).rejects.toMatchObject({ name: 'PermissionDenied' });
  });

  it('list screens and devices', async () => {
    const screens = await screenDetailsCollector.collect(
      fakeContext({
        getScreenDetails: async () => {
          const a = { label: 'DELL U2723QE', isInternal: false, isPrimary: true, width: 3840 };
          return { screens: [a, { label: 'Built-in', isInternal: true }], currentScreen: a };
        },
      }),
    );
    expect(screens.currentIndex).toBe(0);
    expect(screens.screens[0]).toMatchObject({ label: 'DELL U2723QE', width: 3840 });
    const devices = await deviceListCollector.collect(
      fakeContext({
        navigator: {
          mediaDevices: {
            enumerateDevices: async () => [
              { kind: 'audioinput', label: 'AirPods Pro', deviceId: 'd1', groupId: 'g1' },
            ],
          },
          usb: { getDevices: async () => [{ vendorId: 0x046d, productId: 0xc52b }] },
          requestMIDIAccess: async () => ({
            inputs: new Map([['i1', { id: 'i1', name: 'Launchkey', manufacturer: 'Novation' }]]),
            outputs: new Map(),
          }),
        },
      }),
    );
    expect(devices.mediaDevices?.[0]).toMatchObject({ label: 'AirPods Pro' });
    expect(devices.usb?.[0]).toMatchObject({ vendorId: 0x046d });
    expect(devices.midi?.inputs[0]).toMatchObject({ name: 'Launchkey' });
    expect(devices.hid).toBeNull();
  });
});
