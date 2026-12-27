/**
 * Follows the target's HTTP redirect chain before the browser navigates, hop by hop, checking the
 * network policy and robots.txt for every URL before requesting it. The browser cannot be stopped
 * between redirect hops, so this is where a redirect to a disallowed page or to a local address is
 * caught without fetching it. Only response headers are read.
 */

import type { EgressPolicy } from './egress.ts';
import { EgressBlockedError, egressGet, redirectTarget } from './http-client.ts';
import type { RobotsDecision, RobotsView } from './robots.ts';

export type PreflightResult =
  | { kind: 'ok'; chain: string[] }
  | { kind: 'robots'; decision: RobotsDecision; chain: string[] }
  | { kind: 'blocked'; url: string; address: string; target: string; chain: string[] }
  | { kind: 'error'; url: string; error: string; chain: string[] };

export interface PreflightOptions {
  policy: EgressPolicy;
  userAgent: string;
  timeoutMs: number;
  /** Checks robots.txt for every hop; omitted with --ignore-robots. */
  robots?: Pick<RobotsView, 'check'>;
  maxHops?: number;
  /** Root certificates to trust instead of Node's defaults (see GetOptions.roots). For tests. */
  roots?: readonly string[];
  /** Told each "CA Issuers" URL requested for the hops (see GetOptions.onIssuerRequest). */
  onIssuerRequest?: (url: string) => void;
  /** Ends the chain at a hop that answers true, without checking or requesting it. */
  stopAt?: (url: string) => boolean;
}

export async function preflight(url: string, options: PreflightOptions): Promise<PreflightResult> {
  const chain: string[] = [];
  const maxHops = options.maxHops ?? 10;
  let current = url;
  for (let hop = 0; hop <= maxHops; hop++) {
    if (hop > 0 && options.stopAt?.(current)) {
      chain.push(current);
      return { kind: 'ok', chain };
    }
    if (options.robots) {
      const decision = await options.robots.check(current);
      if (!decision.allowed) return { kind: 'robots', decision, chain };
    }
    chain.push(current);
    let next: string | undefined;
    try {
      const result = await egressGet(current, {
        policy: options.policy,
        userAgent: options.userAgent,
        timeoutMs: options.timeoutMs,
        maxBodyBytes: 0,
        ...(options.roots ? { roots: options.roots } : {}),
        ...(options.onIssuerRequest ? { onIssuerRequest: options.onIssuerRequest } : {}),
      });
      next = redirectTarget(result);
    } catch (error) {
      if (error instanceof EgressBlockedError) {
        return {
          kind: 'blocked',
          url: current,
          address: error.address,
          target: error.target,
          chain,
        };
      }
      return { kind: 'error', url: current, error: (error as Error).message, chain };
    }
    if (!next || !/^https?:/.test(next)) return { kind: 'ok', chain };
    current = next;
  }
  return { kind: 'error', url: current, error: `more than ${maxHops} redirects`, chain };
}
