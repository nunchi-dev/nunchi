/**
 * Keeps crawled pages away from the crawler's own machine and network: requests and WebSockets to
 * loopback, private, link-local and `.local` targets are aborted and logged (the observer still
 * records the attempt as evidence). Hosts in `allowHosts` are exempt, which the self-test uses for
 * its synthetic web.
 */

import { classifyUrl, isLocalTarget } from '@nunchi/extension/core';
import type { BrowserContext } from 'playwright';

export interface BlockedRequest {
  url: string;
  target: string;
  kind: 'http' | 'websocket';
}

export interface NetworkPolicy {
  /** Host names (and their subdomains) that are never blocked. */
  allowHosts: readonly string[];
}

export function blockedTarget(url: string, policy: NetworkPolicy): string | undefined {
  const classified = classifyUrl(url);
  if (!classified || !isLocalTarget(classified.target)) return undefined;
  const host = classified.host;
  if (policy.allowHosts.some((allowed) => host === allowed || host.endsWith(`.${allowed}`))) {
    return undefined;
  }
  return classified.target;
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
      log.push({ url, target: blockedTarget(url, policy) ?? 'unknown', kind: 'http' });
      await route.abort('blockedbyclient');
    },
  );
  await context.routeWebSocket(
    (url) => blockedTarget(url.href, policy) !== undefined,
    (ws) => {
      log.push({
        url: ws.url(),
        target: blockedTarget(ws.url(), policy) ?? 'unknown',
        kind: 'websocket',
      });
      ws.close();
    },
  );
}
