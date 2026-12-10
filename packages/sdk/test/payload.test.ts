import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  type CollectAnswer,
  type CollectionPlan,
  type ExecContext,
  PAYLOAD_LIMITS,
  type ProbeParameters,
  resolveCssProbeStylesheet,
  type SkippedCollector,
} from '../src/index.js';

describe('PAYLOAD_LIMITS', () => {
  /** Rows of the limits table in docs/specs/collect-payload.md and the constants that mirror them. */
  const MIRRORS: Readonly<Record<string, readonly (keyof typeof PAYLOAD_LIMITS)[]>> = {
    'Compressed request body': ['maxCompressedBodyBytes'],
    'Decompressed request body': ['maxBodyBytes'],
    'JSON values in the body': ['maxValues'],
    'Payloads stored for one session': ['maxSessionPayloads'],
    'Their bodies together': ['maxSessionBodyBytes'],
    '`signals`, `skipped`': ['maxSignals', 'maxSkipped'],
    '`blobs`': ['maxBlobs'],
    '`rawRuns` per signal': ['maxRawRuns'],
    'Inline blob (`encoding: base64`)': ['maxInlineBlobBytes'],
    'Uploaded blob (`encoding: upload`)': ['maxBlobBytes'],
    'Any other string': ['maxStringBytes'],
  };

  // The contract's limits table names the constants that mirror it; #49 added the session rows.
  it('mirrors every row of the limits table in collect-payload.md', () => {
    const spec = readFileSync(
      new URL('../../../docs/specs/collect-payload.md', import.meta.url),
      'utf8',
    );
    const section = spec.slice(spec.indexOf('## Limits'), spec.indexOf('## Versioning'));
    const rows = section
      .split('\n')
      .filter(
        (line) => line.startsWith('| ') && !line.startsWith('| Limit') && !line.startsWith('| ---'),
      )
      .map((line) => line.split('|').map((cell) => cell.trim()));
    expect(rows.length).toBe(Object.keys(MIRRORS).length);
    for (const [, label, value] of rows) {
      const keys = MIRRORS[label as string];
      expect(keys, `a constant for "${label}"`).toBeDefined();
      const expected =
        Number.parseInt(value as string, 10) *
        ((value as string).includes('MiB') ? 1024 * 1024 : 1);
      for (const key of keys ?? []) expect(PAYLOAD_LIMITS[key], `${key} (${label})`).toBe(expected);
    }
  });
});

// Values from schemas/examples; `satisfies` keeps the wire types and the examples in step.
const probes = {
  iceServers: [
    { urls: ['stun:stun-a.probe.example.com:3478'] },
    {
      urls: ['turn:stun-a.probe.example.com:3478?transport=udp'],
      username: '1796203499:n_3b7e19c25d4f8a60',
      credential: '8cwsyzdaStqcNtP2I8TQ4jxhMis=',
    },
  ],
  resolverProbeUrl:
    'https://n-3b7e19c25d4f8a60-qbz3kfm7xw2pdj4a.r.probe.example.com/r.gif?t=h5ry2nw7kd3mq6vb',
  cssProbeStylesheetUrl: 'cp/n_3b7e19c25d4f8a60-hw5tdx2kcm4pr7nb/1/s.css',
} satisfies ProbeParameters;

// The same cases as analysis/tests/test_contract.py, which checks them against the schema pattern.
const PROBE_PATHS_REJECTED = [
  '/cp/n_3b7e19c25d4f8a60/1/s.css', // root-relative: would drop the API's path prefix
  'https://other.example/cp/n_3b7e19c25d4f8a60/1/s.css',
  '//other.example/s.css',
  'javascript:alert(1)',
  '../cp/n_3b7e19c25d4f8a60/1/s.css',
  'cp/../../s.css',
  './s.css',
  'cp//s.css',
  'cp/s.css?x=1',
  'cp/s.css#x',
  'cp\\s.css',
  ' cp/s.css',
  '',
];

describe('wire types', () => {
  it('carry probe parameters in the collection plan', () => {
    const plan = {
      planVersion: 1,
      planId: 'p_7d1e0c4b9a2f5e83',
      mode: 'delta',
      reason: 'stale',
      collect: ['media.ice', 'net.dns.resolver'],
      issuedAt: '2026-12-02T09:14:59.900Z',
      expiresAt: '2026-12-02T09:19:59.900Z',
      probes,
    } satisfies CollectionPlan;
    // TURN REST API username: "<expiry in Unix seconds>:<page nonce>".
    const [expiry, nonce] = plan.probes.iceServers[1]?.username?.split(':') ?? [];
    expect(Number(expiry)).toBe(Math.floor(Date.parse(plan.issuedAt) / 1000) + 600);
    expect(nonce).toBe('n_3b7e19c25d4f8a60');
  });

  it('resolve the CSS probe stylesheet under the collection API base', () => {
    const path = probes.cssProbeStylesheetUrl;
    // Whatever host or path prefix the API is served under, the stylesheet stays below it.
    expect(resolveCssProbeStylesheet(path, 'https://demo.example/api/plan')).toBe(
      'https://demo.example/api/cp/n_3b7e19c25d4f8a60-hw5tdx2kcm4pr7nb/1/s.css',
    );
    expect(resolveCssProbeStylesheet(path, 'https://collect.example/plan')).toBe(
      'https://collect.example/cp/n_3b7e19c25d4f8a60-hw5tdx2kcm4pr7nb/1/s.css',
    );
    expect(resolveCssProbeStylesheet(path, 'http://localhost:8080/nunchi/plan?x=1')).toBe(
      'http://localhost:8080/nunchi/cp/n_3b7e19c25d4f8a60-hw5tdx2kcm4pr7nb/1/s.css',
    );
    expect(resolveCssProbeStylesheet(path, '/api/plan')).toBeNull(); // no absolute base
  });

  it('refuse a stylesheet value that could leave the collection API base', () => {
    for (const value of PROBE_PATHS_REJECTED) {
      expect(resolveCssProbeStylesheet(value, 'https://demo.example/api/plan'), value).toBeNull();
    }
    expect(
      resolveCssProbeStylesheet(`cp/${'a'.repeat(512)}`, 'https://demo.example/plan'),
    ).toBeNull();
  });

  it('name the execution context of a skip outside the window', () => {
    const contexts: ExecContext[] = ['window', 'worker', 'sharedworker', 'serviceworker', 'iframe'];
    const skipped = {
      id: 'render.webgpu',
      ctx: 'worker',
      reason: 'unsupported',
    } satisfies SkippedCollector;
    expect(contexts).toContain(skipped.ctx);
  });

  it('describe the answer that hands over the next nonce', () => {
    const answer = {
      status: 'stored',
      payloadId: '0192f4a1-7b3c-7e2d-9a10-5c6d7e8f9a0b',
      segment: 1,
      nonce: 'n_5a0c2e7f9b1d4c83',
    } satisfies CollectAnswer;
    // A duplicate without the session cookie carries no nonce: a resend from a bundle must not
    // yield an unused one.
    const duplicate = { status: 'duplicate', payloadId: answer.payloadId } satisfies CollectAnswer;
    expect(duplicate.payloadId).toBe(answer.payloadId);
    expect('nonce' in duplicate).toBe(false);
    const holder: CollectAnswer = { ...duplicate, nonce: answer.nonce };
    expect(holder.nonce).toBe(answer.nonce);
  });
});
