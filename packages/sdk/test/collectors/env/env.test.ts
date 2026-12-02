import { describe, expect, it } from 'vitest';
import { apiSurfaceCollector } from '../../../src/collectors/env/api-surface.js';
import { authPaymentCollector } from '../../../src/collectors/env/auth-payment.js';
import { deviceApisCollector } from '../../../src/collectors/env/device-apis.js';
import { hardwareCollector } from '../../../src/collectors/env/hardware.js';
import { intlCollector } from '../../../src/collectors/env/intl.js';
import { networkInfoCollector } from '../../../src/collectors/env/network-info.js';
import { permissionsCollector } from '../../../src/collectors/env/permissions.js';
import { privacyTracesCollector } from '../../../src/collectors/env/privacy-traces.js';
import { screenCollector } from '../../../src/collectors/env/screen.js';
import { storageCollector } from '../../../src/collectors/env/storage.js';
import { uachCollector } from '../../../src/collectors/env/uach.js';
import { fakeContext, fakeEnvironment } from '../../fake-env.js';

describe('env.uach', () => {
  const navigator = (getHighEntropyValues: () => Promise<unknown>) => ({
    navigator: {
      userAgentData: {
        brands: [
          { brand: 'Chromium', version: '143' },
          { brand: 'Not A(Brand', version: '24' },
        ],
        mobile: false,
        platform: 'Windows',
        getHighEntropyValues,
      },
    },
  });

  it('flattens the requested high-entropy hints next to the low-entropy values', async () => {
    const raw = await uachCollector.collect(
      fakeContext(
        navigator(async () => ({
          architecture: 'x86',
          bitness: '64',
          model: '',
          platformVersion: '15.0.0',
          fullVersionList: [{ brand: 'Chromium', version: '143.0.7499.40' }],
          wow64: false,
          formFactors: ['Desktop'],
          uaFullVersion: 'not requested',
        })),
      ),
    );
    expect(raw).toEqual({
      brands: [
        { brand: 'Chromium', version: '143' },
        { brand: 'Not A(Brand', version: '24' },
      ],
      mobile: false,
      platform: 'Windows',
      architecture: 'x86',
      bitness: '64',
      model: '',
      platformVersion: '15.0.0',
      fullVersionList: [{ brand: 'Chromium', version: '143.0.7499.40' }],
      wow64: false,
      formFactors: ['Desktop'],
      highEntropyError: null,
    });
  });

  it('records a rejected high-entropy request as data', async () => {
    const raw = await uachCollector.collect(
      fakeContext(navigator(() => Promise.reject(new DOMException('denied', 'NotAllowedError')))),
    );
    expect(raw.highEntropyError).toEqual({ name: 'NotAllowedError', message: 'denied' });
    expect(raw.architecture).toBeNull();
    expect(raw.brands).toHaveLength(2);
  });

  it('is unsupported without navigator.userAgentData', () => {
    expect(uachCollector.supports?.(fakeEnvironment({ navigator: {} }))).toBe(false);
  });
});

describe('env.hardware', () => {
  it('reads cores, memory, touch points and the heap limit', async () => {
    const raw = await hardwareCollector.collect(
      fakeContext({
        navigator: { hardwareConcurrency: 8, deviceMemory: 8, maxTouchPoints: 0 },
        performance: { memory: { jsHeapSizeLimit: 4294705152 } },
      }),
    );
    expect(raw).toEqual({
      hardwareConcurrency: 8,
      deviceMemory: 8,
      maxTouchPoints: 0,
      jsHeapSizeLimit: 4294705152,
    });
    const bare = await hardwareCollector.collect(fakeContext({ navigator: {} }));
    expect(bare.deviceMemory).toBeNull();
  });
});

describe('env.screen', () => {
  it('reads geometry and estimates the refresh rate from animation frames', async () => {
    let time = 0;
    const raw = await screenCollector.collect(
      fakeContext({
        screen: { width: 2560, height: 1440, availWidth: 2560, availHeight: 1400, colorDepth: 30 },
        devicePixelRatio: 1.5,
        innerWidth: 1700,
        requestAnimationFrame: (cb: (t: number) => void) => {
          time += 1000 / 144;
          setTimeout(() => cb(time), 0);
          return 1;
        },
        cancelAnimationFrame: () => undefined,
      }),
    );
    expect(raw).toMatchObject({
      width: 2560,
      availHeight: 1400,
      colorDepth: 30,
      devicePixelRatio: 1.5,
    });
    expect(raw.refreshRateHz).toBeCloseTo(144, 5);
    expect(raw.scrollbarWidth).toBeNull(); // no document
  });

  it('reports no refresh rate where frames do not run', async () => {
    const raw = await screenCollector.collect(
      fakeContext({ screen: {}, requestAnimationFrame: () => 1 }),
    );
    expect(raw.refreshRateHz).toBeNull();
  });
});

describe('env.intl', () => {
  it('reads resolved options, DST offsets, ICU counts and formatting samples', async () => {
    const raw = await intlCollector.collect(fakeContext({ Intl, Date }));
    expect(raw.timeZone).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
    expect(raw.locale).toBe(Intl.DateTimeFormat().resolvedOptions().locale);
    expect(typeof raw.timezoneOffsetJanuary).toBe('number');
    expect(raw.supportedValuesCount.timeZone).toBeGreaterThan(100);
    expect(raw.samples.dateFullUtc).toMatch(/2026/);
    expect(raw.localeSort).toHaveLength(17);
  });
});

describe('env.permissions', () => {
  it('queries every name and keeps errors of unknown names', async () => {
    const queried: object[] = [];
    const raw = await permissionsCollector.collect(
      fakeContext({
        navigator: {
          permissions: {
            async query(descriptor: { name: string }) {
              queried.push(descriptor);
              if (descriptor.name === 'nfc') throw new TypeError('unknown permission');
              return { state: descriptor.name === 'geolocation' ? 'granted' : 'prompt' };
            },
          },
        },
        Notification: { permission: 'default' },
      }),
    );
    const byName = new Map(raw.entries.map((entry) => [entry.name, entry]));
    expect(byName.get('geolocation')?.state).toBe('granted');
    expect(byName.get('nfc')).toEqual({
      name: 'nfc',
      state: null,
      error: { name: 'TypeError', message: 'unknown permission' },
    });
    expect(queried).toContainEqual({ name: 'push', userVisibleOnly: true });
    expect(raw.notificationPermission).toBe('default');
  });
});

describe('env.storage', () => {
  it('reads the estimate and persistence without calling persist()', async () => {
    let persistCalls = 0;
    const raw = await storageCollector.collect(
      fakeContext({
        navigator: {
          cookieEnabled: true,
          storage: {
            estimate: async () => ({ quota: 299_977_904_947, usage: 1234 }),
            persisted: async () => false,
            persist: async () => {
              persistCalls += 1;
              return true;
            },
            getDirectory: () => undefined,
          },
        },
        get localStorage(): Storage {
          throw new DOMException('blocked', 'SecurityError');
        },
        indexedDB: {},
      }),
    );
    expect(raw).toMatchObject({ quota: 299_977_904_947, usage: 1234, persisted: false });
    expect(raw.available).toMatchObject({ localStorage: false, indexedDB: true, opfs: true });
    expect(persistCalls).toBe(0);
  });
});

describe('env.network-info', () => {
  it('keeps Infinity as a string instead of losing it in JSON', async () => {
    const raw = await networkInfoCollector.collect(
      fakeContext({
        navigator: {
          connection: {
            effectiveType: '4g',
            rtt: 50,
            downlink: 10,
            downlinkMax: Infinity,
            saveData: false,
          },
        },
      }),
    );
    expect(raw).toMatchObject({ effectiveType: '4g', rtt: 50, downlinkMax: 'Infinity' });
    expect(JSON.parse(JSON.stringify(raw)).downlinkMax).toBe('Infinity');
  });
});

describe('env.api-surface', () => {
  it('lists native interfaces and leaves page-defined globals out', async () => {
    class PageWidget {}
    const scope = { Array, Map, PageWidget, lowercase: Math.max };
    const raw = await apiSurfaceCollector.collect(fakeContext(scope));
    expect(raw.globalInterfaces).toEqual(['Array', 'Map']);
    expect(raw.cssProperties).toBeNull();
    expect(raw.elementPrototype).toBeNull();
  });
});

describe('env.privacy-traces', () => {
  it('reads Brave and storage-access traces', async () => {
    const raw = await privacyTracesCollector.collect(
      fakeContext({
        navigator: { brave: { isBrave: async () => true }, globalPrivacyControl: true },
        document: { hasStorageAccess: async () => false },
      }),
    );
    expect(raw).toMatchObject({
      braveObject: true,
      isBrave: true,
      globalPrivacyControl: true,
      hasStorageAccess: false,
      storageAccessError: null,
    });
  });
});

describe('env.device-apis', () => {
  it('counts media devices without labels and encodes non-finite battery times', async () => {
    const raw = await deviceApisCollector.collect(
      fakeContext({
        navigator: {
          getBattery: async () => ({
            level: 1,
            charging: true,
            chargingTime: 0,
            dischargingTime: Infinity,
          }),
          mediaDevices: {
            enumerateDevices: async () => [
              { kind: 'audioinput', label: '', deviceId: '' },
              { kind: 'videoinput', label: '', deviceId: '' },
              { kind: 'audioinput', label: '', deviceId: '' },
            ],
          },
          keyboard: {
            getLayoutMap: async () =>
              new Map([
                ['KeyQ', 'a'],
                ['KeyA', 'q'],
              ]),
          },
          xr: {
            isSessionSupported: async (mode: string) => {
              if (mode === 'immersive-ar') throw new DOMException('no', 'NotSupportedError');
              return mode === 'inline';
            },
          },
          getGamepads: () => [null, null, null, null],
        },
        PressureObserver: { knownSources: ['cpu'] },
      }),
    );
    expect(raw.battery).toEqual({
      level: 1,
      charging: true,
      chargingTime: 0,
      dischargingTime: 'Infinity',
    });
    expect(raw.mediaDeviceCounts).toEqual({ audioinput: 2, videoinput: 1 });
    expect(raw.mediaDeviceDetailsVisible).toBe(false);
    expect(raw.keyboardLayout).toEqual([
      ['KeyA', 'q'],
      ['KeyQ', 'a'],
    ]);
    expect(raw.xrSupported).toEqual({ inline: true, 'immersive-vr': false, 'immersive-ar': null });
    expect(raw.errors['xr.isSessionSupported(immersive-ar)']?.name).toBe('NotSupportedError');
    expect(raw.gamepads).toBe(4);
    expect(raw.pressure).toEqual(['cpu']);
  });

  it('times out a hanging call instead of hanging the collector', async () => {
    const raw = await deviceApisCollector.collect(
      fakeContext({ navigator: { getBattery: () => new Promise(() => {}) } }),
    );
    expect(raw.battery).toBeNull();
    expect(raw.errors.getBattery?.name).toBe('TimeoutError');
  });
});

describe('env.auth-payment', () => {
  it('reads WebAuthn capabilities and payment availability', async () => {
    const PublicKeyCredential = Object.assign(function PublicKeyCredential() {}, {
      isUserVerifyingPlatformAuthenticatorAvailable: async () => true,
      isConditionalMediationAvailable: async () => false,
      getClientCapabilities: async () => ({ passkeyPlatformAuthenticator: true }),
    });
    const raw = await authPaymentCollector.collect(
      fakeContext({ PublicKeyCredential, PaymentRequest: class {} }),
    );
    expect(raw).toEqual({
      publicKeyCredential: true,
      platformAuthenticator: true,
      conditionalMediation: false,
      clientCapabilities: { passkeyPlatformAuthenticator: true },
      paymentRequest: true,
      applePayCanMakePayments: null,
      errors: {},
    });
  });
});
