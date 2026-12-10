/**
 * Requests from a public page into the visitor's machine or local network: loopback, private,
 * link-local and mDNS (`.local`) targets, by HTTP, WebSocket, beacons, elements or WebRTC
 * STUN/TURN servers. Pages that are themselves served locally are not reported, since talking to
 * local hosts is their normal behaviour.
 */

import { classifyHost, classifyIceServerUrl, classifyUrl, isLocalTarget } from '../address.ts';
import type { CompleteFinding } from '../findings.ts';
import { hostOf } from '../url.ts';
import { list, str, uniqueSorted } from '../util.ts';
import { type DetectContext, eventsOf, type Indexed, makeFinding } from './common.ts';

const MAX_TARGETS = 20;

export function detectLocalNetwork(ctx: DetectContext): CompleteFinding[] {
  const pageHost = hostOf(ctx.pageUrl);
  if (!pageHost || isLocalTarget(classifyHost(pageHost))) return [];

  const evidence: Indexed[] = [];
  const targets: string[] = [];
  const classes: string[] = [];
  const apis: string[] = [];
  const add = (item: Indexed, host: string, port: string, target: string, api: string) => {
    evidence.push(item);
    targets.push(port ? `${host.includes(':') ? `[${host}]` : host}:${port}` : host);
    classes.push(target);
    apis.push(api);
  };

  // A peer's servers are reported when it is constructed and again on `setConfiguration`.
  const peerServers = new Set<string>();
  for (const item of eventsOf(ctx, 'net.request', 'rtc.peer')) {
    const docHost = hostOf(item.event.doc.url);
    if (docHost && isLocalTarget(classifyHost(docHost))) continue;
    if (item.event.kind === 'net.request') {
      const url = str(item.event.data.url);
      const classified = url ? classifyUrl(url) : undefined;
      if (classified && isLocalTarget(classified.target)) {
        add(item, classified.host, classified.port, classified.target, item.event.api);
      }
      continue;
    }
    for (const server of list(item.event.data.servers)) {
      const classified = typeof server === 'string' ? classifyIceServerUrl(server) : undefined;
      if (!classified || !isLocalTarget(classified.target)) continue;
      const key = `${item.event.doc.id}|${String(item.event.data.pc)}|${String(server)}`;
      if (peerServers.has(key)) continue;
      peerServers.add(key);
      add(item, classified.host, classified.port, classified.target, item.event.api);
    }
  }
  if (evidence.length === 0) return [];
  return [
    makeFinding(
      'local-network.request',
      'high',
      {
        targets: uniqueSorted(targets).slice(0, MAX_TARGETS),
        classes: uniqueSorted(classes),
        apis: uniqueSorted(apis),
        requests: evidence.length,
      },
      evidence,
    ),
  ];
}
