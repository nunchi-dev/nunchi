import { invoke, rawNumberOrNull, settle } from '../../core/probe.js';
import { asBoolean, asString, readProp, stringArray } from '../../core/read.js';
import type { Collector, SignalError } from '../../core/types.js';

const XR_MODES = ['inline', 'immersive-vr', 'immersive-ar'] as const;
const CALL_TIMEOUT_MS = 500;

/**
 * Raw device API values (registry: env.device-apis, catalog B11). Every call here answers without
 * a prompt: media devices are only counted (labels need a T3 permission), gamepads are only
 * counted (ids appear after interaction), and no device chooser is opened.
 */
export interface DeviceApisRaw {
  readonly battery: {
    readonly level: number | string | null;
    readonly charging: boolean | null;
    /** Seconds; "Infinity" when unknown or not charging. */
    readonly chargingTime: number | string | null;
    readonly dischargingTime: number | string | null;
  } | null;
  readonly bluetoothAvailable: boolean | null;
  readonly xrSupported: Record<string, boolean | null> | null;
  /** `navigator.keyboard.getLayoutMap()` entries sorted by code (layout, not typed keys). */
  readonly keyboardLayout: Array<[string, string]> | null;
  readonly mediaDeviceCounts: Record<string, number> | null;
  /** Whether any device exposed a label or id (it should not before a permission). */
  readonly mediaDeviceDetailsVisible: boolean | null;
  /** Length of `navigator.getGamepads()` (slots; ids appear only after interaction). */
  readonly gamepads: number | null;
  /** `PressureObserver.knownSources`. */
  readonly pressure: string[] | null;
  readonly devicePosture: string | null;
  /** `navigator.windowControlsOverlay.visible`. */
  readonly windowControlsOverlay: boolean | null;
  /** Errors of the individual calls, by API. */
  readonly errors: Record<string, SignalError>;
}

export const deviceApisCollector: Collector<DeviceApisRaw> = {
  id: 'env.device-apis',
  version: 1,
  tier: 'T1',
  stability: 'M',
  cost: 'cheap',
  contexts: ['window'],
  requires: { secureContext: true },
  timeoutMs: 2000,
  params: { xrModes: [...XR_MODES] },
  async collect({ env }) {
    const scope = env.global;
    const navigator = readProp(scope, 'navigator');
    const errors: Record<string, SignalError> = {};
    const call = async <T>(api: string, run: () => T | Promise<T>): Promise<T | null> => {
      const result = await settle(Promise.resolve().then(run), CALL_TIMEOUT_MS, api);
      if (result.ok) return result.value;
      errors[api] = result.error;
      return null;
    };
    const present = (target: unknown, name: string) => typeof readProp(target, name) === 'function';

    const batteryManager = present(navigator, 'getBattery')
      ? await call('getBattery', () => invoke(navigator, 'getBattery') as Promise<unknown>)
      : null;
    const bluetooth = readProp(navigator, 'bluetooth');
    const xr = readProp(navigator, 'xr');
    const keyboard = readProp(navigator, 'keyboard');
    const mediaDevices = readProp(navigator, 'mediaDevices');

    const [bluetoothAvailable, xrSupported, layout, devices] = await Promise.all([
      present(bluetooth, 'getAvailability')
        ? call('bluetooth.getAvailability', () => invoke(bluetooth, 'getAvailability'))
        : null,
      present(xr, 'isSessionSupported')
        ? Promise.all(
            XR_MODES.map(async (mode) => {
              const supported = await call(`xr.isSessionSupported(${mode})`, () =>
                invoke(xr, 'isSessionSupported', mode),
              );
              return [mode, asBoolean(supported)] as const;
            }),
          ).then((entries) => Object.fromEntries(entries))
        : null,
      present(keyboard, 'getLayoutMap')
        ? call('keyboard.getLayoutMap', () => invoke(keyboard, 'getLayoutMap'))
        : null,
      present(mediaDevices, 'enumerateDevices')
        ? call('enumerateDevices', () => invoke(mediaDevices, 'enumerateDevices'))
        : null,
    ]);

    let keyboardLayout: Array<[string, string]> | null = null;
    if (layout && typeof (layout as Map<string, string>).forEach === 'function') {
      keyboardLayout = [];
      (layout as Map<string, string>).forEach((key, code) => {
        keyboardLayout?.push([code, key]);
      });
      keyboardLayout.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    }
    let mediaDeviceCounts: Record<string, number> | null = null;
    let mediaDeviceDetailsVisible: boolean | null = null;
    if (Array.isArray(devices)) {
      mediaDeviceCounts = {};
      mediaDeviceDetailsVisible = false;
      for (const device of devices) {
        const kind = asString(readProp(device, 'kind')) ?? 'unknown';
        mediaDeviceCounts[kind] = (mediaDeviceCounts[kind] ?? 0) + 1;
        if (asString(readProp(device, 'label')) || asString(readProp(device, 'deviceId'))) {
          mediaDeviceDetailsVisible = true;
        }
      }
    }
    const gamepads = present(navigator, 'getGamepads')
      ? await call('getGamepads', () => invoke(navigator, 'getGamepads'))
      : null;
    const pressure = readProp(readProp(scope, 'PressureObserver'), 'knownSources');

    return {
      battery: batteryManager
        ? {
            level: rawNumberOrNull(readProp(batteryManager, 'level')),
            charging: asBoolean(readProp(batteryManager, 'charging')),
            chargingTime: rawNumberOrNull(readProp(batteryManager, 'chargingTime')),
            dischargingTime: rawNumberOrNull(readProp(batteryManager, 'dischargingTime')),
          }
        : null,
      bluetoothAvailable: asBoolean(bluetoothAvailable),
      xrSupported,
      keyboardLayout,
      mediaDeviceCounts,
      mediaDeviceDetailsVisible,
      gamepads:
        gamepads && typeof readProp(gamepads, 'length') === 'number'
          ? (readProp(gamepads, 'length') as number)
          : null,
      pressure: stringArray(Array.isArray(pressure) ? [...pressure] : null),
      devicePosture: asString(readProp(readProp(navigator, 'devicePosture'), 'type')),
      windowControlsOverlay: asBoolean(
        readProp(readProp(navigator, 'windowControlsOverlay'), 'visible'),
      ),
      errors,
    };
  },
};
