/**
 * robots.txt (RFC 9309) for the one URL Radar visits per site, its home page. The group for the
 * most specific matching user-agent token applies (else `*`); within it the longest matching rule
 * wins and `allow` wins ties. A missing file (4xx) allows everything; an unreachable one (5xx,
 * network error) disallows everything, as the RFC requires.
 */

export interface RobotsRule {
  allow: boolean;
  path: string;
}

export interface RobotsGroup {
  agents: string[];
  rules: RobotsRule[];
}

export interface RobotsDecision {
  allowed: boolean;
  status?: number;
  reason: 'rules' | 'missing' | 'unreachable' | 'ignored';
}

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
  if (status === undefined || status >= 500) {
    return status === undefined
      ? { allowed: false, reason: 'unreachable' }
      : { allowed: false, status, reason: 'unreachable' };
  }
  if (status >= 400) return { allowed: true, status, reason: 'missing' };
  return { allowed: robotsAllows(parseRobots(text ?? ''), agent, path), status, reason: 'rules' };
}
