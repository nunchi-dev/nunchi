import { describe, expect, it } from 'vitest';
import {
  type CollectAnswer,
  type CollectionPlan,
  type ExecContext,
  type ProbeParameters,
  resolveCssProbeStylesheet,
  type SkippedCollector,
} from '../src/index.js';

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
