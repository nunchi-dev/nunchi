/**
 * WebRTC: peer connections with their STUN/TURN servers (read back through the original
 * `getConfiguration`, so no page getters run) when they are constructed, through either global
 * name, and when `setConfiguration` changes them; ICE gathering, media use, and reads of ICE
 * candidates and SDP.
 */

import {
  bare,
  hookAccessor,
  hookConstructor,
  hookMethod,
  methodOf,
  protoOf,
  type Win,
} from '../hooks.ts';
import { P } from '../pristine.ts';
import type { Recorder } from '../recorder.ts';

const MAX_SERVERS = 16;

export function instrumentRtc(win: Win, rec: Recorder): void {
  const pcProto = protoOf(win, 'RTCPeerConnection');
  if (!pcProto) return;
  const getConfiguration = methodOf(pcProto, 'getConfiguration');
  const ids = new P.WeakMap<object, number>();
  const idOf = (pc: unknown): number | undefined => {
    if (typeof pc !== 'object' || pc === null) return undefined;
    let id = ids.get(pc);
    if (id === undefined) {
      id = rec.nextId();
      ids.set(pc, id);
    }
    return id;
  };

  const onConstruct = (pc: object) => {
    rec.record(
      'rtc.peer',
      'RTCPeerConnection',
      { pc: idOf(pc), servers: serversOf(getConfiguration(pc)) },
      { fingerprinting: true },
    );
  };
  const globals = win as unknown as Record<string, unknown>;
  const original = globals.RTCPeerConnection;
  hookConstructor(win, 'RTCPeerConnection', onConstruct);
  const legacy = P.getOwnPropertyDescriptor(win, 'webkitRTCPeerConnection');
  if (legacy && typeof legacy.value === 'function') {
    if (legacy.value === original) {
      // Chromium's alias is the same constructor: it gets the same wrapper, which also keeps
      // `webkitRTCPeerConnection === RTCPeerConnection` true.
      P.defineProperty(
        win,
        'webkitRTCPeerConnection',
        bare({ ...legacy, value: globals.RTCPeerConnection }),
      );
    } else {
      hookConstructor(win, 'webkitRTCPeerConnection', onConstruct);
    }
  }

  // Servers can also be set after construction.
  hookMethod(pcProto, 'setConfiguration', (self, _args, _result, threw) => {
    if (threw) return;
    rec.record(
      'rtc.peer',
      'RTCPeerConnection.setConfiguration',
      { pc: idOf(self), servers: serversOf(getConfiguration(self)) },
      { fingerprinting: true },
    );
  });

  for (const method of ['createDataChannel', 'createOffer', 'setLocalDescription']) {
    hookMethod(pcProto, method, (self) => {
      rec.record(
        'rtc.gather',
        `RTCPeerConnection.${method}`,
        { pc: idOf(self) },
        { fingerprinting: true },
      );
    });
  }
  for (const method of ['addTrack', 'addTransceiver', 'addStream']) {
    hookMethod(pcProto, method, (self) => {
      rec.record('rtc.media', `RTCPeerConnection.${method}`, { pc: idOf(self) });
    });
  }

  const candidateProto = protoOf(win, 'RTCIceCandidate');
  for (const property of ['candidate', 'address']) {
    hookAccessor(candidateProto, property, {
      get: () =>
        rec.record('rtc.read', `RTCIceCandidate.${property}`, {}, { fingerprinting: true }),
    });
  }
  hookAccessor(protoOf(win, 'RTCSessionDescription'), 'sdp', {
    get: () => rec.record('rtc.read', 'RTCSessionDescription.sdp', {}, { fingerprinting: true }),
  });
}

/** Server URLs from an `RTCConfiguration` returned by the browser. */
function serversOf(configuration: unknown): string[] {
  const servers: string[] = [];
  const iceServers = (configuration as { iceServers?: unknown } | undefined)?.iceServers;
  if (!P.isArray(iceServers)) return servers;
  for (const server of iceServers) {
    const urls = (server as { urls?: unknown } | undefined)?.urls;
    for (const url of P.isArray(urls) ? urls : [urls]) {
      if (typeof url === 'string' && servers.length < MAX_SERVERS) servers.push(url.slice(0, 300));
    }
  }
  return servers;
}
