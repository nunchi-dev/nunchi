/**
 * WebRTC address probing: a peer connection that gathers ICE candidates without sending any audio
 * or video, typically with a STUN server, to learn the visitor's public address, local candidates
 * or the SDP capability list. Confidence is high when the page reads the candidates or the SDP.
 */

import { classifyIceServerUrl } from '../address.ts';
import type { CompleteFinding, Confidence } from '../findings.ts';
import { list, unique, uniqueSorted } from '../util.ts';
import { type DetectContext, docScoped, eventsOf, type Indexed, makeFinding } from './common.ts';

interface Peer {
  servers: string[];
  events: Indexed[];
  gathering: boolean;
  media: boolean;
}

export function detectWebrtcProbe(ctx: DetectContext): CompleteFinding[] {
  const peers = new Map<string, Peer>();
  const peerOf = (item: Indexed): Peer | undefined => {
    const key = docScoped(item.event, item.event.data.pc);
    if (!key) return undefined;
    let peer = peers.get(key);
    if (!peer) {
      peer = { servers: [], events: [], gathering: false, media: false };
      peers.set(key, peer);
    }
    peer.events.push(item);
    return peer;
  };
  for (const item of eventsOf(ctx, 'rtc.peer', 'rtc.gather', 'rtc.media')) {
    const peer = peerOf(item);
    if (!peer) continue;
    if (item.event.kind === 'rtc.peer') {
      peer.servers.push(
        ...list(item.event.data.servers).filter((s): s is string => typeof s === 'string'),
      );
    } else if (item.event.kind === 'rtc.gather') {
      peer.gathering = true;
    } else {
      peer.media = true;
    }
  }
  const probes = [...peers.values()].filter((p) => p.gathering && !p.media);
  const reads = eventsOf(ctx, 'rtc.read');
  if (probes.length === 0) return [];

  const servers = unique(probes.flatMap((p) => p.servers));
  const hostsFor = (schemes: string[]): string[] =>
    uniqueSorted(
      servers
        .map((s) => classifyIceServerUrl(s))
        .filter((c) => c !== undefined && schemes.includes(c.scheme))
        .map((c) => (c?.port ? `${c.host}:${c.port}` : (c?.host ?? ''))),
    );
  const readApis = reads.map((r) => r.event.api);
  const candidateRead = readApis.some((a) => /candidate|address/i.test(a));
  const sdpRead = readApis.some((a) => /sdp|Description/i.test(a));
  const confidence: Confidence = reads.length > 0 ? 'high' : 'medium';
  return [
    makeFinding(
      'webrtc.ice-probe',
      confidence,
      {
        peerConnections: probes.length,
        stunServers: hostsFor(['stun', 'stuns']),
        turnServers: hostsFor(['turn', 'turns']),
        candidateRead,
        sdpRead,
      },
      [...probes.flatMap((p) => p.events), ...reads],
    ),
  ];
}
