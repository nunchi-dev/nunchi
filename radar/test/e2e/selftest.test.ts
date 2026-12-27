/**
 * Completion check for Radar v0: crawl 100 local synthetic sites with the real crawler and match
 * every site against its ground truth, with raw evidence (visit record, call log, script hashes,
 * HAR) present for each. Nothing leaves the machine (see selftest.ts).
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { runSelftest } from '../../src/selftest.ts';

let outDir: string | undefined;

afterAll(async () => {
  if (outDir) await rm(outDir, { recursive: true, force: true });
});

describe('Radar self-test', () => {
  it('crawls 100 local sites and matches the ground truth of every one', async () => {
    outDir = await mkdtemp(join(tmpdir(), 'radar-selftest-'));
    const result = await runSelftest({
      sites: 100,
      concurrency: 8,
      outDir,
      // RADAR_NO_SANDBOX=1 where Chromium's sandbox cannot start (see the README).
      sandbox: process.env.RADAR_NO_SANDBOX !== '1',
    });
    expect(result.mismatches).toEqual([]);
    expect(result.report.summary).toMatchObject({
      sites: 100,
      completed: 100,
      statuses: { ok: 99, 'http-error': 1 },
      sitesWithFingerprinting: 80,
      firstPartyFingerprintingSites: 40,
      techniques: {
        audio: 40,
        canvas: 50,
        webgl: 40,
        fonts: 50,
        webrtc: 30,
        'local-network': 10,
        'server-side': 40,
      },
    });
    // Every local-network attempt was stopped before it left the browser.
    const delta = result.report.sites.find((s) => s.domain === 'site-006.example');
    expect(delta?.blockedLocalRequests).toBe(3);
  });
});
