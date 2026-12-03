/**
 * Public crawls need two statements from the operator, since Radar cannot check either:
 *
 * - `--isolated`: this machine is a disposable container or VM, so a compromised browser, or a
 *   page that reaches a service some way the egress policy does not foresee, reaches a throwaway
 *   environment instead of the operator's own machine and network. Container marks do not show
 *   that: Toolbx, Distrobox and many dev containers share the host's network and the user's home.
 *   A container Radar recognises is recorded as evidence, nothing more.
 * - how the machine that runs this one, and the router, are kept out of reach. From inside a
 *   container or a VM behind NAT their public addresses are not this machine's interfaces, so
 *   the egress policy cannot know them, and a page learns them from the crawler's own connections.
 *   The operator names them with `--deny-address`, or states with `--host-unreachable` that a
 *   firewall drops traffic from this environment to them (README, Safety).
 *
 * run.json records both, with the container Radar recognised.
 */

import { existsSync, readFileSync } from 'node:fs';

export interface Isolation {
  /** The operator stated with `--isolated` that this machine is a disposable container or VM. */
  declared: boolean;
  /** The container runtime Radar recognised by its marks: evidence only, never a substitute. */
  container?: string;
}

/** How the run keeps the host and the router out of reach, as the operator gave it. */
export interface HostShield {
  /** Addresses given with `--deny-address` (a count: the addresses are the operator's). */
  deniedAddresses: number;
  /** `--host-unreachable`: a firewall drops traffic from this environment to the host and router. */
  hostUnreachable: boolean;
}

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
  // Toolbx shares the host's network and home; recorded as such.
  if (probe.exists('/run/.toolboxenv')) return '/run/.toolboxenv (Toolbx)';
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
  return container ? { declared, container } : { declared };
}

export class IsolationRequiredError extends Error {
  constructor(remote: number, isolation: Isolation) {
    super(
      `${remote} target(s) are on the public internet. Radar crawls public sites only from a ` +
        'disposable container or VM (see radar/README.md, Safety); on one, pass --isolated to ' +
        'say so.' +
        (isolation.container
          ? ` A container was recognised (${isolation.container}), but a container may share ` +
            "this machine's network and home directory (Toolbx, Distrobox, dev containers), so " +
            'that alone is not enough.'
          : ''),
    );
  }
}

export class HostReachableError extends Error {
  constructor(remote: number) {
    super(
      `${remote} target(s) are on the public internet. A page can name the public address of ` +
        'the machine that runs this container or VM, or of the router, and Radar cannot see ' +
        'either from here. Pass --deny-address for each of them, or --host-unreachable if a ' +
        'firewall drops traffic from this environment to them (see radar/README.md, Safety).',
    );
  }
}

/**
 * Throws unless a crawl with public targets runs where the operator declared a disposable machine
 * and said how the host and the router are kept out of reach.
 */
export function requireIsolation(remote: number, isolation: Isolation, shield: HostShield): void {
  if (remote === 0) return;
  if (!isolation.declared) throw new IsolationRequiredError(remote, isolation);
  if (shield.deniedAddresses === 0 && !shield.hostUnreachable) {
    throw new HostReachableError(remote);
  }
}
