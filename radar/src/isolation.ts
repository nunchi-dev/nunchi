/**
 * Public crawls run only in a disposable container or VM. A compromised browser, or a page that
 * reaches a service of the machine some way the egress policy does not foresee, then reaches a
 * throwaway environment instead of the operator's own machine and network.
 *
 * Radar recognises the usual Linux container runtimes by their marks. A VM cannot be told apart
 * from an ordinary machine reliably, so on one the operator states it with `--isolated`; the run
 * records which of the two applied.
 */

import { existsSync, readFileSync } from 'node:fs';

export type Isolation =
  | { kind: 'container'; evidence: string }
  | { kind: 'declared' }
  | { kind: 'none' };

/** What Radar can see of its environment; replaced in tests. */
export interface IsolationProbe {
  platform: string;
  exists(path: string): boolean;
  read(path: string): string | undefined;
  env: Record<string, string | undefined>;
}

export const SYSTEM_PROBE: IsolationProbe = {
  platform: process.platform,
  exists: (path) => existsSync(path),
  read: (path) => {
    try {
      return readFileSync(path, 'utf8');
    } catch {
      return undefined;
    }
  },
  env: process.env,
};

const CGROUP_MARKS = /docker|kubepods|containerd|libpod|lxc|garden/;

/** The container runtime this process runs in, as far as its marks tell. */
export function detectContainer(probe: IsolationProbe = SYSTEM_PROBE): string | undefined {
  if (probe.platform !== 'linux') return undefined;
  if (probe.exists('/.dockerenv')) return '/.dockerenv';
  if (probe.exists('/run/.containerenv')) return '/run/.containerenv';
  const runtime = probe.env.container;
  if (runtime) return `container=${runtime}`;
  const cgroup = probe.read('/proc/1/cgroup') ?? '';
  const mark = CGROUP_MARKS.exec(cgroup)?.[0];
  return mark ? `/proc/1/cgroup: ${mark}` : undefined;
}

export function isolationOf(declared: boolean, probe: IsolationProbe = SYSTEM_PROBE): Isolation {
  const container = detectContainer(probe);
  if (container) return { kind: 'container', evidence: container };
  return declared ? { kind: 'declared' } : { kind: 'none' };
}

export class IsolationRequiredError extends Error {
  constructor(remote: number) {
    super(
      `${remote} target(s) are on the public internet. Radar crawls public sites only from a ` +
        'disposable container or VM (see radar/README.md, Safety). Run it in a container, or on ' +
        'a disposable VM pass --isolated to say so.',
    );
  }
}

/** Throws unless a crawl with public targets runs in a recognised or declared isolation. */
export function requireIsolation(remote: number, isolation: Isolation): void {
  if (remote > 0 && isolation.kind === 'none') throw new IsolationRequiredError(remote);
}
