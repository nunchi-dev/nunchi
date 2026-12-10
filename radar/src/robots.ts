/**
 * robots.txt (RFC 9309). Rules apply per authority (scheme, host, port) and are matched against
 * the path and query of each page Radar loads in the top-level frame: the target, every redirect
 * hop and any later navigation. The group for the most specific matching user-agent token applies
 * (else `*`); within it the longest matching rule wins and `allow` wins ties.
 *
 * A missing file (4xx other than 429) allows everything. A file that cannot be fetched (5xx, 429,
 * network error, more than five redirects) disallows everything, as the RFC requires. So does a
 * host whose certificate does not verify, which is reported apart as `tls`: that says something
 * about the site's certificate, not about whether the site is up. A robots.txt whose redirect
 * chain leads to a local address is refused by the network policy and reported as `blocked`.
 */

import type { EgressPolicy } from './egress.ts';
import {
  EgressBlockedError,
  egressGet,
  redirectTarget,
  TlsVerificationError,
} from './http-client.ts';

export interface RobotsRule {
  allow: boolean;
  path: string;
}

export interface RobotsGroup {
  agents: string[];
  rules: RobotsRule[];
}

export type RobotsReason = 'rules' | 'missing' | 'unreachable' | 'tls' | 'blocked' | 'ignored';

export interface RobotsDecision {
  allowed: boolean;
  /** HTTP status of the robots.txt response. */
  status?: number;
  reason: RobotsReason;
  /** The page URL the decision is about. */
  url?: string;
  /** Why robots.txt could not be fetched (network error, certificate, policy refusal). */
  error?: string;
}

/** robots.txt bodies beyond this size are cut, as RFC 9309 allows (it requires at least 500 KiB). */
const MAX_ROBOTS_BYTES = 512 * 1024;
const MAX_REDIRECTS = 5;

export function parseRobots(text: string): RobotsGroup[] {
  const groups: RobotsGroup[] = [];
  let current: RobotsGroup | undefined;
  let lastWasAgent = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    const colon = line.indexOf(':');
    if (colon === -1) continue;
    const field = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (field === 'user-agent') {
      if (!current || !lastWasAgent) {
        current = { agents: [], rules: [] };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
      lastWasAgent = true;
      continue;
    }
    lastWasAgent = false;
    if (!current) continue;
    if (field === 'allow' || field === 'disallow') {
      // An empty Disallow allows everything and contributes no rule.
      if (value !== '') current.rules.push({ allow: field === 'allow', path: value });
    }
  }
  return groups;
}

export function robotsAllows(groups: readonly RobotsGroup[], agent: string, path: string): boolean {
  const token = agent.toLowerCase();
  const specific = groups.filter((g) => g.agents.includes(token));
  const applicable = specific.length > 0 ? specific : groups.filter((g) => g.agents.includes('*'));
  const rules = applicable.flatMap((g) => g.rules);
  let best: RobotsRule | undefined;
  for (const rule of rules) {
    if (!matches(rule.path, path)) continue;
    if (
      !best ||
      rule.path.length > best.path.length ||
      (rule.path.length === best.path.length && rule.allow)
    ) {
      best = rule;
    }
  }
  return best ? best.allow : true;
}

function matches(pattern: string, path: string): boolean {
  const anchored = pattern.endsWith('$');
  const body = anchored ? pattern.slice(0, -1) : pattern;
  const regex = body
    .split('*')
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  return new RegExp(`^${regex}${anchored ? '$' : ''}`).test(path);
}

export function decideRobots(
  status: number | undefined,
  text: string | undefined,
  agent: string,
  path: string,
): RobotsDecision {
  if (status === undefined || status >= 500 || status === 429) {
    return status === undefined
      ? { allowed: false, reason: 'unreachable' }
      : { allowed: false, status, reason: 'unreachable' };
  }
  if (status >= 400) return { allowed: true, status, reason: 'missing' };
  if (status < 200 || status >= 300) return { allowed: false, status, reason: 'unreachable' };
  return { allowed: robotsAllows(parseRobots(text ?? ''), agent, path), status, reason: 'rules' };
}

/** What robots.txt of one origin says, fetched once. */
type OriginRobots =
  | { kind: 'fetched'; status: number; text: string }
  | { kind: 'failed'; reason: 'unreachable' | 'tls' | 'blocked'; status?: number; error: string };

export interface RobotsCheckerOptions {
  policy: EgressPolicy;
  agent: string;
  userAgent: string;
  timeoutMs: number;
  /** Root certificates to trust instead of Node's defaults (see GetOptions.roots). For tests. */
  roots?: readonly string[];
}

/** What one visit uses of the checker (RobotsChecker.forVisit). */
export type RobotsView = Pick<RobotsChecker, 'check' | 'peek'>;

/** robots.txt decisions per page URL, fetching each origin's file once per run. */
export class RobotsChecker {
  private readonly options: RobotsCheckerOptions;
  private readonly pending = new Map<string, Promise<OriginRobots>>();
  private readonly settled = new Map<string, OriginRobots>();

  constructor(options: RobotsCheckerOptions) {
    this.options = options;
  }

  /**
   * The decision for a page URL. `onIssuerRequest` is told the "CA Issuers" URLs requested if this
   * call is the one that fetches the origin's robots.txt.
   */
  async check(url: string, onIssuerRequest?: (url: string) => void): Promise<RobotsDecision> {
    const parsed = new URL(url);
    let pending = this.pending.get(parsed.origin);
    if (!pending) {
      pending = this.fetchOrigin(parsed.origin, onIssuerRequest).then((result) => {
        this.settled.set(parsed.origin, result);
        return result;
      });
      this.pending.set(parsed.origin, pending);
    }
    return this.decide(await pending, parsed);
  }

  /** The checker for one visit: the issuer certificates fetched for it are told to `note`. */
  forVisit(note: (url: string) => void): RobotsView {
    return { check: (url) => this.check(url, note), peek: (url) => this.peek(url) };
  }

  /** The decision when the origin's robots.txt is already known; undefined otherwise. */
  peek(url: string): RobotsDecision | undefined {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return undefined;
    }
    const known = this.settled.get(parsed.origin);
    return known ? this.decide(known, parsed) : undefined;
  }

  private decide(known: OriginRobots, url: URL): RobotsDecision {
    const page = url.href;
    if (known.kind === 'failed') {
      const decision: RobotsDecision = {
        allowed: false,
        reason: known.reason,
        url: page,
        error: known.error,
      };
      if (known.status !== undefined) decision.status = known.status;
      return decision;
    }
    const decision = decideRobots(
      known.status,
      known.text,
      this.options.agent,
      `${url.pathname}${url.search}`,
    );
    return { ...decision, url: page };
  }

  private async fetchOrigin(
    origin: string,
    onIssuerRequest: ((url: string) => void) | undefined,
  ): Promise<OriginRobots> {
    let url = `${origin}/robots.txt`;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      let result: Awaited<ReturnType<typeof egressGet>>;
      try {
        result = await egressGet(url, {
          policy: this.options.policy,
          userAgent: this.options.userAgent,
          timeoutMs: this.options.timeoutMs,
          maxBodyBytes: MAX_ROBOTS_BYTES,
          ...(this.options.roots ? { roots: this.options.roots } : {}),
          ...(onIssuerRequest ? { onIssuerRequest } : {}),
        });
      } catch (error) {
        if (error instanceof EgressBlockedError) {
          return { kind: 'failed', reason: 'blocked', error: error.message };
        }
        if (error instanceof TlsVerificationError) {
          return { kind: 'failed', reason: 'tls', error: error.message };
        }
        return { kind: 'failed', reason: 'unreachable', error: (error as Error).message };
      }
      const next = redirectTarget(result);
      if (next) {
        url = next;
        continue;
      }
      return { kind: 'fetched', status: result.status, text: result.body.toString('utf8') };
    }
    return { kind: 'failed', reason: 'unreachable', error: 'more than five redirects' };
  }
}
