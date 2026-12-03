/**
 * Public crawls run only in a recognised container or a declared disposable machine (review
 * finding radar-r2-1).
 */

import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { crawl } from '../../src/crawl.ts';
import {
  detectContainer,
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

describe('isolation', () => {
  it('recognises the usual Linux container runtimes by their marks', () => {
    expect(detectContainer(probe({ exists: (p) => p === '/.dockerenv' }))).toBe('/.dockerenv');
    expect(detectContainer(probe({ exists: (p) => p === '/run/.containerenv' }))).toBe(
      '/run/.containerenv',
    );
    expect(detectContainer(probe({ env: { container: 'podman' } }))).toBe('container=podman');
    expect(detectContainer(probe({ read: () => '12:pids:/kubepods/besteffort/pod1/abc\n' }))).toBe(
      '/proc/1/cgroup: kubepods',
    );
    expect(detectContainer(probe({ read: () => '0::/\n' }))).toBeUndefined();
    // Other systems are never assumed to be containers.
    expect(detectContainer(probe({ platform: 'win32', exists: () => true }))).toBeUndefined();
  });

  it('requires a container or a declaration for public targets only', () => {
    const none = isolationOf(false, probe());
    expect(none).toEqual({ kind: 'none' });
    expect(() => requireIsolation(0, none)).not.toThrow();
    expect(() => requireIsolation(3, none)).toThrow(IsolationRequiredError);
    expect(() => requireIsolation(3, isolationOf(true, probe()))).not.toThrow();
    expect(isolationOf(false, probe({ exists: (p) => p === '/.dockerenv' }))).toEqual({
      kind: 'container',
      evidence: '/.dockerenv',
    });
  });

  it.skipIf(detectContainer() !== undefined)(
    'refuses a public crawl outside a container before writing or launching anything',
    async () => {
      const dir = await mkdtemp(join(tmpdir(), 'radar-isolation-'));
      const outDir = join(dir, 'run');
      try {
        await expect(
          crawl({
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
          }),
        ).rejects.toThrow(IsolationRequiredError);
        expect(existsSync(outDir)).toBe(false);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );
});
