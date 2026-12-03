/**
 * Public crawls need the operator's word that the machine is disposable and that the host and the
 * router are out of reach (review findings radar-r2-1, radar-r3-4).
 */

import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { type CrawlOptions, crawl } from '../../src/crawl.ts';
import {
  detectContainer,
  HostReachableError,
  type IsolationProbe,
  IsolationRequiredError,
  isolationOf,
  requireIsolation,
} from '../../src/isolation.ts';

function probe(overrides: Partial<IsolationProbe> = {}): IsolationProbe {
  return {
    platform: 'linux',
    exists: () => false,
    read: () => undefined,
    env: {},
    ...overrides,
  };
}

const NAMED = { deniedAddresses: 2, hostUnreachable: false };
const NOTHING = { deniedAddresses: 0, hostUnreachable: false };

describe('isolation', () => {
  it('recognises the usual Linux container runtimes by their marks', () => {
    expect(detectContainer(probe({ exists: (p) => p === '/.dockerenv' }))).toBe('/.dockerenv');
    expect(detectContainer(probe({ exists: (p) => p === '/run/.containerenv' }))).toBe(
      '/run/.containerenv',
    );
    expect(
      detectContainer(
        probe({ exists: (p) => p === '/run/.toolboxenv' || p === '/run/.containerenv' }),
      ),
    ).toBe('/run/.toolboxenv (Toolbx)');
    expect(detectContainer(probe({ env: { container: 'podman' } }))).toBe('container=podman');
    expect(detectContainer(probe({ read: () => '12:pids:/kubepods/besteffort/pod1/abc\n' }))).toBe(
      '/proc/1/cgroup: kubepods',
    );
    expect(detectContainer(probe({ read: () => '0::/\n' }))).toBeUndefined();
    // Other systems are never assumed to be containers.
    expect(detectContainer(probe({ platform: 'win32', exists: () => true }))).toBeUndefined();
  });

  it('needs --isolated for public targets, whatever container it recognises (radar-r3-4)', () => {
    const none = isolationOf(false, probe());
    expect(none).toEqual({ declared: false });
    expect(() => requireIsolation(0, none, NOTHING)).not.toThrow();
    expect(() => requireIsolation(3, none, NAMED)).toThrow(IsolationRequiredError);
    // A container that shares the host's network and home has the same marks as a disposable one.
    for (const marks of [
      { exists: (p: string) => p === '/.dockerenv' },
      { exists: (p: string) => p === '/run/.containerenv' },
      { exists: (p: string) => p === '/run/.toolboxenv' },
      { env: { container: 'podman' } },
      { read: () => '0::/system.slice/docker-1f2e.scope\n' },
    ]) {
      const isolation = isolationOf(false, probe(marks));
      expect(isolation.container).toBeDefined();
      expect(() => requireIsolation(3, isolation, NAMED)).toThrow(
        /A container was recognised .* that alone is not enough/,
      );
    }
    const declared = isolationOf(true, probe({ exists: (p) => p === '/.dockerenv' }));
    expect(declared).toEqual({ declared: true, container: '/.dockerenv' });
    expect(() => requireIsolation(3, declared, NAMED)).not.toThrow();
    expect(isolationOf(true, probe())).toEqual({ declared: true });
  });

  it('needs the host and the router named or stated unreachable for public targets (radar-r2-1)', () => {
    const declared = isolationOf(true, probe({ exists: (p) => p === '/.dockerenv' }));
    expect(() => requireIsolation(3, declared, NOTHING)).toThrow(HostReachableError);
    expect(() => requireIsolation(3, declared, NAMED)).not.toThrow();
    expect(() =>
      requireIsolation(3, declared, { deniedAddresses: 0, hostUnreachable: true }),
    ).not.toThrow();
    // Local crawls need neither.
    expect(() => requireIsolation(0, isolationOf(false, probe()), NOTHING)).not.toThrow();
  });

  it('refuses a public crawl before writing or launching anything', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'radar-isolation-'));
    const outDir = join(dir, 'run');
    const options: CrawlOptions = {
      targets: [{ rank: 1, domain: 'example.com', url: 'https://example.com/' }],
      outDir,
      concurrency: 1,
      timeoutMs: 1000,
      settleMs: 0,
      allowRemote: true,
      respectRobots: true,
      headless: true,
      vendors: [],
      blocklistFiles: [],
      list: {},
    };
    try {
      // Refused in or out of a container: the operator has not said this one is disposable.
      await expect(crawl({ ...options, denyAddresses: ['192.0.2.1'] })).rejects.toThrow(
        IsolationRequiredError,
      );
      await expect(crawl({ ...options, isolated: true })).rejects.toThrow(HostReachableError);
      expect(existsSync(outDir)).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
