import { finiteOrNull, invoke, settle } from '../../core/probe.js';
import { asString, readProp } from '../../core/read.js';
import type { Collector, SignalError } from '../../core/types.js';

const CALL_TIMEOUT_MS = 20_000;

/**
 * Raw device labels and identifiers (registry: hw.device-list, catalog H5). T3: runs only after
 * consent for every listed permission. Media devices are enumerated (labels appear once camera or
 * microphone access was granted earlier; no stream is opened here). USB, HID, serial and Bluetooth
 * list the devices the site was already granted, without a chooser. Web MIDI requests access,
 * which may prompt: the visitor consented to `midi`.
 */
export interface DeviceListRaw {
  readonly mediaDevices: Array<Record<string, string | null>> | null;
  readonly usb: Array<Record<string, unknown>> | null;
  readonly hid: Array<Record<string, unknown>> | null;
  readonly serial: Array<Record<string, unknown>> | null;
  readonly bluetooth: Array<Record<string, unknown>> | null;
  readonly midi: {
    readonly inputs: Array<Record<string, string | null>>;
    readonly outputs: Array<Record<string, string | null>>;
  } | null;
  readonly errors: Record<string, SignalError>;
}

const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

function midiPorts(map: unknown): Array<Record<string, string | null>> {
  const out: Array<Record<string, string | null>> = [];
  if (map && typeof (map as Map<string, unknown>).forEach === 'function') {
    (map as Map<string, unknown>).forEach((port) => {
      out.push({
        id: asString(readProp(port, 'id')),
        name: asString(readProp(port, 'name')),
        manufacturer: asString(readProp(port, 'manufacturer')),
        version: asString(readProp(port, 'version')),
      });
    });
  }
  return out;
}

export const deviceListCollector: Collector<DeviceListRaw> = {
  id: 'hw.device-list',
  version: 1,
  tier: 'T3',
  stability: 'S',
  cost: 'cheap',
  contexts: ['window'],
  requires: {
    secureContext: true,
    permission: ['camera', 'microphone', 'usb', 'hid', 'serial', 'bluetooth', 'midi'],
  },
  timeoutMs: 30_000,
  async collect({ env }) {
    const navigator = readProp(env.global, 'navigator');
    const errors: Record<string, SignalError> = {};
    const call = async (api: string, target: unknown, method: string, ...args: unknown[]) => {
      if (typeof readProp(target, method) !== 'function') return null;
      const result = await settle(
        Promise.resolve().then(() => invoke(target, method, ...args)),
        CALL_TIMEOUT_MS,
        api,
      );
      if (result.ok) return result.value;
      errors[api] = result.error;
      return null;
    };
    const [media, usb, hid, serial, bluetooth, midi] = await Promise.all([
      call('enumerateDevices', readProp(navigator, 'mediaDevices'), 'enumerateDevices'),
      call('usb.getDevices', readProp(navigator, 'usb'), 'getDevices'),
      call('hid.getDevices', readProp(navigator, 'hid'), 'getDevices'),
      call('serial.getPorts', readProp(navigator, 'serial'), 'getPorts'),
      call('bluetooth.getDevices', readProp(navigator, 'bluetooth'), 'getDevices'),
      call('requestMIDIAccess', navigator, 'requestMIDIAccess', { sysex: false }),
    ]);
    return {
      mediaDevices:
        media === null
          ? null
          : list(media).map((device) => ({
              kind: asString(readProp(device, 'kind')),
              label: asString(readProp(device, 'label')),
              deviceId: asString(readProp(device, 'deviceId')),
              groupId: asString(readProp(device, 'groupId')),
            })),
      usb:
        usb === null
          ? null
          : list(usb).map((device) => ({
              vendorId: finiteOrNull(readProp(device, 'vendorId')),
              productId: finiteOrNull(readProp(device, 'productId')),
              productName: asString(readProp(device, 'productName')),
              manufacturerName: asString(readProp(device, 'manufacturerName')),
              serialNumber: asString(readProp(device, 'serialNumber')),
            })),
      hid:
        hid === null
          ? null
          : list(hid).map((device) => ({
              vendorId: finiteOrNull(readProp(device, 'vendorId')),
              productId: finiteOrNull(readProp(device, 'productId')),
              productName: asString(readProp(device, 'productName')),
            })),
      serial:
        serial === null
          ? null
          : list(serial).map((port) => {
              const info = (() => {
                try {
                  return invoke(port, 'getInfo');
                } catch {
                  return null;
                }
              })();
              return {
                usbVendorId: finiteOrNull(readProp(info, 'usbVendorId')),
                usbProductId: finiteOrNull(readProp(info, 'usbProductId')),
              };
            }),
      bluetooth:
        bluetooth === null
          ? null
          : list(bluetooth).map((device) => ({
              id: asString(readProp(device, 'id')),
              name: asString(readProp(device, 'name')),
            })),
      midi:
        midi === null
          ? null
          : {
              inputs: midiPorts(readProp(midi, 'inputs')),
              outputs: midiPorts(readProp(midi, 'outputs')),
            },
      errors,
    };
  },
};
