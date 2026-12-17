import { afterEach, describe, expect, it, vi } from 'vitest';
import { apiSurfaceCollector } from '../../../src/collectors/env/api-surface.js';
import { authPaymentCollector } from '../../../src/collectors/env/auth-payment.js';
import { deviceApisCollector } from '../../../src/collectors/env/device-apis.js';
import { hardwareCollector } from '../../../src/collectors/env/hardware.js';
import { intlCollector } from '../../../src/collectors/env/intl.js';
import { networkInfoCollector } from '../../../src/collectors/env/network-info.js';
import { permissionsCollector } from '../../../src/collectors/env/permissions.js';
import {
  type PrivacyTracesRaw,
  privacyTracesCollector,
} from '../../../src/collectors/env/privacy-traces.js';
import { screenCollector } from '../../../src/collectors/env/screen.js';
import { storageCollector } from '../../../src/collectors/env/storage.js';
import { uachCollector } from '../../../src/collectors/env/uach.js';
import { runCollector } from '../../../src/core/runner.js';
import { fakeContext, fakeEnvironment } from '../../fake-env.js';

describe('env.uach', () => {
  const navigator = (getHighEntropyValues: (hints: string[]) => Promise<unknown>) => ({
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

  it('keeps the four-hint and the extra-hint answers as returned', async () => {
    const asked: string[][] = [];
    const raw = await uachCollector.collect(
      fakeContext(
        navigator(async (hints: string[]) => {
          asked.push(hints);
          return hints.includes('architecture')
            ? {
                architecture: 'x86',
                bitness: '64',
                model: '',
                platformVersion: '15.0.0',
                mobile: false,
              }
            : { fullVersionList: [{ brand: 'Chromium', version: '143.0.7499.40' }], wow64: false };
        }),
      ),
    );
    expect(asked).toEqual([
      ['architecture', 'bitness', 'model', 'platformVersion'],
      ['fullVersionList', 'wow64', 'formFactors'],
    ]);
    expect(raw).toEqual({
      brands: [
        { brand: 'Chromium', version: '143' },
        { brand: 'Not A(Brand', version: '24' },
      ],
      mobile: false,
      platform: 'Windows',
      highEntropy: {
        architecture: 'x86',
        bitness: '64',
        model: '',
        platformVersion: '15.0.0',
        mobile: false,
      },
      highEntropyError: null,
      // formFactors was not returned, so it is omitted as well (W9 contract §1.1).
      highEntropyExtra: {
        fullVersionList: [{ brand: 'Chromium', version: '143.0.7499.40' }],
        wow64: false,
      },
      highEntropyExtraError: null,
    });
  });

  it('records a rejected high-entropy request as data', async () => {
    const raw = await uachCollector.collect(
      fakeContext(navigator(() => Promise.reject(new DOMException('denied', 'NotAllowedError')))),
    );
    expect(raw.highEntropyError).toEqual({ name: 'NotAllowedError', message: 'denied' });
    expect(raw.highEntropy).toBeNull();
    expect(raw.brands).toHaveLength(2);
  });

  it('records nulls without navigator.userAgentData', async () => {
    const raw = await uachCollector.collect(fakeContext({ navigator: {} }));
    expect(raw).toEqual({
      brands: null,
      mobile: null,
      platform: null,
      highEntropy: null,
      highEntropyError: null,
      highEntropyExtra: null,
      highEntropyExtraError: null,
    });
  });
});

describe('env.hardware', () => {
  it('reads cores, memory, touch points and the heap limit', async () => {
    const raw = await hardwareCollector.collect(
      fakeContext({
        navigator: {
          hardwareConcurrency: 8,
          deviceMemory: 8,
          maxTouchPoints: 0,
          msMaxTouchPoints: 0,
        },
        performance: { memory: { jsHeapSizeLimit: 4294705152 } },
      }),
    );
    expect(raw).toEqual({
      hardwareConcurrency: 8,
      deviceMemory: 8,
      maxTouchPoints: 0,
      msMaxTouchPoints: 0,
      jsHeapSizeLimit: 4294705152,
    });
    const bare = await hardwareCollector.collect(fakeContext({ navigator: {} }));
    expect(bare.deviceMemory).toBeNull();
    const spoofed = await hardwareCollector.collect(
      fakeContext({ navigator: { hardwareConcurrency: '8' } }),
    );
    expect(spoofed.hardwareConcurrency).toBe('8'); // kept as returned
  });
});

describe('env.screen', () => {
  it('reads geometry and never times animation frames', async () => {
    let frameRequests = 0;
    let time = 0;
    const scope = {
      screen: { width: 2560, height: 1440, availWidth: 2560, availHeight: 1400, colorDepth: 30 },
      devicePixelRatio: 1.5,
      innerWidth: 1700,
      requestAnimationFrame: (cb: (t: number) => void) => {
        frameRequests += 1;
        time += 1000 / 144;
        setTimeout(() => cb(time), 0);
        return frameRequests;
      },
      cancelAnimationFrame: () => undefined,
    };
    const raw = await screenCollector.collect(fakeContext(scope));
    expect(raw).toMatchObject({
      width: 2560,
      availHeight: 1400,
      colorDepth: 30,
      devicePixelRatio: 1.5,
    });
    // Frame intervals are statistical: engine.timers samples them, the server derives the rate.
    expect(raw.refreshRateHz).toBeNull();
    expect(frameRequests).toBe(0);
    expect(raw.scrollbarWidth).toBeNull(); // no document
    expect(raw.deviceXDPI).toBeNull();
    expect(Object.keys(raw).slice(-3)).toEqual(['refreshRateHz', 'deviceXDPI', 'deviceYDPI']);
    // An emulator-class record regenerates bit for bit.
    expect(await screenCollector.collect(fakeContext(scope))).toEqual(raw);
  });
});

describe('env.intl', () => {
  it('reads resolved options, DST offsets, ICU counts and formatting samples', async () => {
    const raw = await intlCollector.collect(fakeContext({ Intl, Date }));
    expect(raw.timeZone).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
    expect(raw.locale).toBe(Intl.DateTimeFormat().resolvedOptions().locale);
    expect(typeof raw.timezoneOffsetJanuary).toBe('number');
    expect(raw).toMatchObject({ intl: true, dateTimeFormat: true, year: new Date().getFullYear() });
    expect(raw.timezoneOffsetNow).toBe(new Date().getTimezoneOffset());
    expect(raw.supportedValuesCount.timeZone).toBeGreaterThan(100);
    expect(raw.samples.dateFullUtc).toMatch(/2026/);
    expect(raw.localeSort).toHaveLength(17);
  });

  // FingerprintJS reproduces these cases from the record: dateTimeLocale -1 or -2, and the time
  // zone as UTC±offset from the January and July offsets.
  const offsets = () => {
    const year = new Date().getFullYear();
    return {
      year,
      timezoneOffsetJanuary: new Date(year, 0, 1).getTimezoneOffset(),
      timezoneOffsetJuly: new Date(year, 6, 1).getTimezoneOffset(),
      timezoneOffsetNow: new Date().getTimezoneOffset(),
    };
  };
  const instant = new Date('2026-01-02T03:04:05.006Z'); // params.sampleInstant

  it('records a missing Intl as data, with the offsets that need no Intl', async () => {
    const raw = await intlCollector.collect(fakeContext({ Date }));
    expect(raw).toMatchObject({
      intl: false,
      dateTimeFormat: false,
      timeZone: null,
      locale: null,
      calendar: null,
      numberingSystem: null,
      hourCycle: null,
      hour12: null,
      numberFormat: null,
      collator: null,
      ...offsets(),
    });
    expect(raw.supportedValuesCount).toEqual({
      calendar: null,
      collation: null,
      currency: null,
      numberingSystem: null,
      timeZone: null,
      unit: null,
    });
    // Date and String methods still answer without the Intl global.
    expect(raw.samples).toEqual({
      dateFullUtc: null,
      dateDefault: instant.toLocaleString(),
      dateString: instant.toString(),
      number: null,
      currency: null,
      compact: null,
      percent: null,
      relativeTime: null,
      list: null,
      pluralOrdinal: null,
      displayRegion: null,
      displayLanguage: null,
    });
    expect(raw.localeSort).toHaveLength(17);
  });

  it('records a missing Intl.DateTimeFormat as data and keeps the rest of Intl', async () => {
    const withoutDateTimeFormat = Object.create(Intl, { DateTimeFormat: { value: undefined } });
    const raw = await intlCollector.collect(fakeContext({ Intl: withoutDateTimeFormat, Date }));
    expect(raw).toMatchObject({
      intl: true,
      dateTimeFormat: false,
      timeZone: null,
      locale: null,
      calendar: null,
      numberingSystem: null,
      hourCycle: null,
      hour12: null,
      ...offsets(),
    });
    expect(raw.samples.dateFullUtc).toBeNull();
    expect(raw.samples.number).toBe(new Intl.NumberFormat().format(1234567.891));
    expect(raw.numberFormat).toMatchObject({
      locale: Intl.NumberFormat().resolvedOptions().locale,
    });
    expect(raw.supportedValuesCount.timeZone).toBeGreaterThan(100);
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
    expect(raw).toMatchObject({
      quota: 299_977_904_947,
      quotaError: null,
      usage: 1234,
      persisted: false,
    });
    expect(raw.apis).toEqual({
      localStorage: 'SecurityError',
      sessionStorage: 'absent',
      indexedDB: 'present',
      openDatabase: 'absent',
    });
    expect(raw.available).toMatchObject({ opfs: true, caches: false });
    expect(persistCalls).toBe(0);
  });

  describe('with a stalled quota manager', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    const scope = (persisted: () => Promise<boolean>) => ({
      navigator: {
        cookieEnabled: true,
        storage: {
          estimate: () => new Promise(() => {}),
          persisted,
          getDirectory: () => undefined,
        },
      },
      localStorage: {},
      indexedDB: {},
    });

    /**
     * The record, or 'timed out' when it is not there by the collector's own timeout: at that
     * point the runner records a timeout and keeps no raw value at all.
     */
    const collectBeforeTimeout = async (global: object) => {
      vi.useFakeTimers();
      const outcome = Promise.race([
        storageCollector.collect(fakeContext(global)),
        new Promise<'timed out'>((resolve) => {
          setTimeout(() => resolve('timed out'), storageCollector.timeoutMs);
        }),
      ]);
      await vi.advanceTimersByTimeAsync(storageCollector.timeoutMs);
      return outcome;
    };

    const record = {
      apis: {
        localStorage: 'present',
        sessionStorage: 'absent',
        indexedDB: 'present',
        openDatabase: 'absent',
      },
      quota: null,
      quotaError: { name: 'TimeoutError', message: 'estimate exceeded 1000 ms' },
      usage: null,
      persisted: true,
      cookieEnabled: true,
      available: { caches: false, serviceWorker: false, opfs: true, storageBuckets: false },
    };

    it('keeps the record when estimate() never settles and persisted() is slow', async () => {
      const slowPersisted = () =>
        new Promise<boolean>((resolve) => {
          setTimeout(() => resolve(true), 600);
        });
      expect(await collectBeforeTimeout(scope(slowPersisted))).toEqual(record);
    });

    it('keeps the record when neither call settles', async () => {
      const raw = await collectBeforeTimeout(scope(() => new Promise(() => {})));
      expect(raw).toEqual({ ...record, persisted: null });
    });
  });
});

describe('env.network-info', () => {
  it('keeps Infinity as a tagged jsvalue instead of losing it in JSON', async () => {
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
    expect(raw).toMatchObject({
      effectiveType: '4g',
      rtt: 50,
      downlinkMax: { $js: 'number', v: 'Infinity' },
    });
    expect(JSON.parse(JSON.stringify(raw)).downlinkMax).toEqual({ $js: 'number', v: 'Infinity' });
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

  it('lists the engine CSS properties without the custom properties of the page', async () => {
    // Review finding sdk-env-css-r2-1: a page's variables and @property registrations are listed
    // by getComputedStyle like properties of the engine.
    const names = ['color', '--page', 'font-size', '--registered'];
    const scope = {
      document: { documentElement: {} },
      getComputedStyle: () => ({ length: names.length, item: (i: number) => names[i] }),
    };
    const raw = await apiSurfaceCollector.collect(fakeContext(scope));
    expect(raw.cssProperties).toEqual(['color', 'font-size']);
  });

  it('runs the 95 engine probes of params.probes, null where a probe throws', async () => {
    const ids = apiSurfaceCollector.params?.probes as string[];
    expect(ids).toHaveLength(95);
    expect(new Set(ids).size).toBe(95);
    const raw = await apiSurfaceCollector.collect(
      fakeContext({
        navigator: { webkitPersistentStorage: {}, brave: {} },
        BatteryManager: function BatteryManager() {},
        Set,
        Promise,
        Intl,
        chrome: { runtime: {} },
      }),
    );
    expect(Object.keys(raw.probes)).toEqual(ids);
    expect(raw.probes).toMatchObject({
      'in:window.BatteryManager': true,
      'in:window.safari': false,
      'in:navigator.webkitPersistentStorage': true,
      'in:document.caretPositionFromPoint': null,
      'in:Set.prototype.union': true,
      'in:URLPattern.prototype.hasRegExpGroups': null,
      'in:Promise.try': 'try' in Promise,
      'str:window.Intl': '[object Intl]',
      'truthy:navigator.brave': true,
      'obj:window.chrome': true,
      'obj:window.safari': false,
      'call:document.createEvent(TouchEvent)': false,
      'css:height|1lh': null,
    });
  });
});

describe('env.privacy-traces', () => {
  it('reads Brave, cookie, frame and storage-access traces', async () => {
    let cookie = '';
    const document = {
      hasStorageAccess: async () => false,
      createElement: () => ({ attributionSourceId: 42 }),
      get cookie() {
        return cookie;
      },
      set cookie(value: string) {
        cookie = value.includes('1970') ? '' : (value.split(';')[0] ?? '');
      },
    };
    const scope: Record<string, unknown> = {
      navigator: { brave: { isBrave: async () => true }, globalPrivacyControl: true },
      document,
    };
    scope.top = scope;
    const raw = await privacyTracesCollector.collect(fakeContext(scope));
    expect(cookie).toBe('');
    expect(raw).toMatchObject({
      brave: true,
      cookieWriteTest: true,
      attributionSourceId: 42,
      framed: false,
      crossOriginAncestor: false,
      privateMode: null,
      isBrave: true,
      globalPrivacyControl: true,
      hasStorageAccess: false,
      storageAccessError: null,
    });
  });
});

describe('env.privacy-traces, calls that never settle', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function hangingScope(): Record<string, unknown> {
    const never = () => new Promise<boolean>(() => undefined);
    const scope: Record<string, unknown> = {
      navigator: { brave: { isBrave: never } },
      document: { hasStorageAccess: never, createElement: () => ({}), cookie: '' },
    };
    scope.top = scope;
    return scope;
  }

  it('waits for both at once, well within the limit of 1 s (#59)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let raw: PrivacyTracesRaw | undefined;
    void privacyTracesCollector.collect(fakeContext(hangingScope())).then((value) => {
      raw = value;
    });
    await vi.advanceTimersByTimeAsync(500);
    expect(raw).toMatchObject({
      isBrave: null,
      hasStorageAccess: null,
      storageAccessError: { name: 'TimeoutError', message: 'hasStorageAccess exceeded 500 ms' },
    });
  });

  it('keeps its record through the runner, on a real clock (#59)', async () => {
    // One after the other, the two waits took 1000 ms, the collector's whole limit, and the
    // runner recorded a timeout with no raw value.
    const result = await runCollector(privacyTracesCollector, {
      env: { ...fakeEnvironment(hangingScope()), now: () => performance.now() },
      context: 'window',
      consentTier: 'T1',
    });
    expect(result.ok).toBe(true);
    expect(result.timedOut ?? false).toBe(false);
    expect(result.ms).toBeLessThan(900);
  });

  it('stops waiting before the deadline (#59)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let raw: PrivacyTracesRaw | undefined;
    // tickMs 0: the clock stays at 0, so 300 ms are left after the margin.
    const ctx = fakeContext(hangingScope(), { deadline: 400, tickMs: 0 });
    void privacyTracesCollector.collect(ctx).then((value) => {
      raw = value;
    });
    await vi.advanceTimersByTimeAsync(299);
    expect(raw).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(raw?.storageAccessError).toEqual({
      name: 'TimeoutError',
      message: 'hasStorageAccess exceeded 300 ms',
    });
  });

  it('keeps its fixed waits when the clock reads NaN (#59 review)', async () => {
    // A page that took the clocks away: the runner's deadline is NaN as well.
    const later = () => new Promise<boolean>((resolve) => setTimeout(() => resolve(true), 20));
    const scope: Record<string, unknown> = {
      navigator: { brave: { isBrave: later } },
      document: { hasStorageAccess: later, createElement: () => ({}), cookie: '' },
    };
    scope.top = scope;
    const result = await runCollector(privacyTracesCollector, {
      env: { ...fakeEnvironment(scope), now: () => Number.NaN },
      context: 'window',
      consentTier: 'T1',
    });
    expect(result.raw).toMatchObject({
      isBrave: true,
      hasStorageAccess: true,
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
      dischargingTime: { $js: 'number', v: 'Infinity' },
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
    const scope: Record<string, unknown> = { PublicKeyCredential, PaymentRequest: class {} };
    scope.parent = scope;
    const raw = await authPaymentCollector.collect(fakeContext(scope));
    expect(raw).toEqual({
      applePay: {
        constructorIsFunction: false,
        canMakePaymentsIsFunction: false,
        canMakePayments: null,
        canMakePaymentsError: null,
        supportsVersionMax: null,
        supportsVersionError: null,
      },
      webauthn: {
        publicKeyCredential: true,
        uvpaa: true,
        clientCapabilities: { passkeyPlatformAuthenticator: true },
      },
      conditionalMediation: false,
      paymentRequest: true,
      errors: {},
    });
  });

  it('reads Apple Pay as FingerprintJS does, versions on https only', async () => {
    const ApplePaySession = Object.assign(function ApplePaySession() {}, {
      canMakePayments: () => true,
      supportsVersion: (v: number) => v <= 14,
    });
    const scope: Record<string, unknown> = {
      ApplePaySession,
      location: { protocol: 'https:', origin: 'https://lab.example' },
    };
    scope.parent = scope;
    const raw = await authPaymentCollector.collect(fakeContext(scope));
    expect(raw.applePay).toEqual({
      constructorIsFunction: true,
      canMakePaymentsIsFunction: true,
      canMakePayments: true,
      canMakePaymentsError: null,
      supportsVersionMax: 14,
      supportsVersionError: null,
    });
  });

  it('calls no Apple Pay method under a cross-origin ancestor, where WebKit would log', async () => {
    const calls: string[] = [];
    const ApplePaySession = Object.assign(function ApplePaySession() {}, {
      canMakePayments: () => {
        calls.push('canMakePayments');
        return true;
      },
      supportsVersion: (v: number) => {
        calls.push(`supportsVersion(${v})`);
        return v <= 14;
      },
    });
    const scope = {
      ApplePaySession,
      location: { protocol: 'https:', origin: 'https://embedded.example' },
      parent: {
        get location(): Location {
          throw new DOMException(
            'Blocked a frame from accessing a cross-origin frame.',
            'SecurityError',
          );
        },
      },
    };
    const raw = await authPaymentCollector.collect(fakeContext(scope));
    expect(calls).toEqual([]);
    expect(raw.applePay).toEqual({
      constructorIsFunction: true,
      canMakePaymentsIsFunction: true,
      canMakePayments: null,
      canMakePaymentsError: null,
      supportsVersionMax: null,
      supportsVersionError: null,
    });
  });
});
