/**
 * The browser-side half of the network policy: requests and WebSockets whose URL names a loopback,
 * private, link-local or `.local` host are aborted in the browser and logged with their full URL
 * (the observer still records the attempt as evidence). This only sees the first URL of each
 * request; the filtering proxy (proxy.ts) enforces the same policy on resolved addresses for every
 * hop and connection, so this layer is for clearer evidence, not for safety.
 *
 * `allowOrigins` exempts the target's own origin when Radar crawls a local target.
 */

import { classifyUrl, isLocalTarget } from '@nunchi/extension/core';
import type { BrowserContext } from 'playwright';

export interface BlockedRequest {
  /** Full URL, or `host:port` for a refused proxy tunnel. */
  url: string;
  /** Network class of the refused address: loopback, private, link-local, ... */
  target: string;
  kind: 'http' | 'websocket' | 'connect';
  /** The resolved address the proxy refused to connect to. */
  address?: string;
  /** Which layer refused it: the browser route, the proxy, or a pre-flight request. */
  via?: 'route' | 'proxy' | 'preflight' | 'robots';
}

export interface NetworkPolicy {
  /** Host names (and their subdomains) that are never blocked. */
  allowHosts: readonly string[];
  /** Origins (`scheme://host:port`) that are never blocked: the target of a local crawl. */
  allowOrigins?: readonly string[];
}

export function blockedTarget(url: string, policy: NetworkPolicy): string | undefined {
  const classified = classifyUrl(url);
  if (!classified || !isLocalTarget(classified.target)) return undefined;
  const host = classified.host;
  if (policy.allowHosts.some((allowed) => host === allowed || host.endsWith(`.${allowed}`))) {
    return undefined;
  }
  if (policy.allowOrigins?.length) {
    const origin = originOf(url);
    if (origin && policy.allowOrigins.includes(origin)) return undefined;
  }
  return classified.target;
}

/** `scheme://host:port` with the port always written, so origins compare reliably. */
export function originOf(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    const scheme =
      parsed.protocol === 'ws:' ? 'http:' : parsed.protocol === 'wss:' ? 'https:' : parsed.protocol;
    const port = parsed.port || (scheme === 'https:' ? '443' : '80');
    return `${scheme}//${parsed.hostname.toLowerCase()}:${port}`;
  } catch {
    return undefined;
  }
}

export async function applyNetworkPolicy(
  context: BrowserContext,
  policy: NetworkPolicy,
  log: BlockedRequest[],
): Promise<void> {
  await context.route(
    (url) => blockedTarget(url.href, policy) !== undefined,
    async (route) => {
      const url = route.request().url();
      log.push({
        url,
        target: blockedTarget(url, policy) ?? 'unknown',
        kind: 'http',
        via: 'route',
      });
      await route.abort('blockedbyclient').catch(() => undefined);
    },
  );
  await context.routeWebSocket(
    (url) => blockedTarget(url.href, policy) !== undefined,
    (ws) => {
      log.push({
        url: ws.url(),
        target: blockedTarget(ws.url(), policy) ?? 'unknown',
        kind: 'websocket',
        via: 'route',
      });
      ws.close();
    },
  );
}
