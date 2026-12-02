import { type JsValue, jsNumber } from '../../core/probe.js';
import { asBoolean, asString, readProp } from '../../core/read.js';
import type { Collector } from '../../core/types.js';

/** Raw Network Information API values (registry: env.network-info, catalog B8). Volatile. */
export interface NetworkInfoRaw {
  readonly effectiveType: string | null;
  readonly type: string | null;
  /** jsvalue numbers: `downlinkMax` is often Infinity, sent as `{"$js": "number", "v": "Infinity"}`. */
  readonly rtt: JsValue;
  readonly downlink: JsValue;
  readonly downlinkMax: JsValue;
  readonly saveData: boolean | null;
}

export const networkInfoCollector: Collector<NetworkInfoRaw> = {
  id: 'env.network-info',
  version: 1,
  tier: 'T1',
  stability: 'V',
  cost: 'cheap',
  contexts: ['window', 'worker'],
  timeoutMs: 250,
  phase: 't0',
  supports: (env) => readProp(readProp(env.global, 'navigator'), 'connection') !== undefined,
  async collect({ env }) {
    const connection = readProp(readProp(env.global, 'navigator'), 'connection');
    return {
      effectiveType: asString(readProp(connection, 'effectiveType')),
      type: asString(readProp(connection, 'type')),
      rtt: jsNumber(readProp(connection, 'rtt')),
      downlink: jsNumber(readProp(connection, 'downlink')),
      downlinkMax: jsNumber(readProp(connection, 'downlinkMax')),
      saveData: asBoolean(readProp(connection, 'saveData')),
    };
  },
};
