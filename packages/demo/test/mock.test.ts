import { SIGNALS, type SignalId } from '@nunchi/sdk';
import { describe, expect, it } from 'vitest';
import { isComplete, pendingLayers, type VisitorReport } from '../src/data/model.js';
import {
  generateCollectPayload,
  generateReport,
  generateRevisitResult,
  oneInFor,
} from '../src/mock/generate.js';
import { PERSONA_IDS, PERSONAS } from '../src/mock/personas.js';
import { createRng, seedFrom } from '../src/mock/rng.js';
import {
  errorsOf,
  validateCollectPayload,
  validateRevisitResult,
  validateVisitorReport,
} from './schemas.js';

/** Every registry id a report refers to, wherever it appears. */
function referencedSignals(report: VisitorReport): SignalId[] {
  const ids: SignalId[] = [];
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) value.forEach(visit);
    else if (value && typeof value === 'object') {
      for (const [key, inner] of Object.entries(value)) {
        // Rule parameters hold values (font names in `missing`), not signal ids.
        if (key === 'params') continue;
        if ((key === 'signals' || key === 'missing') && Array.isArray(inner)) ids.push(...inner);
        else if (key === 'signal' && typeof inner === 'string') ids.push(inner as SignalId);
        else visit(inner);
      }
    }
  };
  visit(report);
  return ids;
}

const DOCUMENTATION_ADDRESS = /^(192\.0\.2\.|198\.51\.100\.|203\.0\.113\.|2001:db8:)/;

describe('rng', () => {
  it('is deterministic per seed', () => {
    const a = createRng(seedFrom('x'));
    const b = createRng(seedFrom('x'));
    expect([a.next(), a.hex(8), a.int(1, 6)]).toEqual([b.next(), b.hex(8), b.int(1, 6)]);
    expect(createRng(1).hex(16)).not.toBe(createRng(2).hex(16));
  });

  it('stays in range', () => {
    const rng = createRng(7);
    for (let i = 0; i < 1000; i++) {
      const n = rng.int(3, 5);
      expect(n).toBeGreaterThanOrEqual(3);
      expect(n).toBeLessThanOrEqual(5);
    }
    expect(() => rng.pick([])).toThrow(RangeError);
  });
});

describe.each(PERSONA_IDS)('persona %s', (persona) => {
  const report = generateReport(persona, { seed: 42 });

  it('validates against the visitor-report schema draft', () => {
    expect(validateVisitorReport(report), errorsOf(validateVisitorReport)).toBe(true);
  });

  it('refers only to registry signals', () => {
    for (const id of referencedSignals(report)) expect(SIGNALS, id).toHaveProperty(id);
  });

  it('uses documentation addresses only', () => {
    const addresses = [
      report.network?.ip.status === 'ok' ? report.network.ip.value.address : null,
      report.network?.dns.status === 'ok' ? report.network.dns.value.resolver : null,
      report.network?.webrtc.status === 'ok' ? report.network.webrtc.value.publicIp : null,
    ].filter((a): a is string => a !== null);
    expect(addresses.length).toBeGreaterThan(0);
    for (const address of addresses) expect(address).toMatch(DOCUMENTATION_ADDRESS);
  });

  it('produces a collect payload that matches schemas/collect-payload.schema.json', () => {
    const payload = generateCollectPayload(persona, { seed: 42 });
    expect(validateCollectPayload(payload), errorsOf(validateCollectPayload)).toBe(true);
    for (const signal of payload.signals) expect(signal.v).toBe(SIGNALS[signal.id].version);
    // Content-addressed blobs (contract PR #10): ref equals sha256.
    for (const blob of payload.blobs ?? []) expect(blob.ref).toBe(blob.sha256);
    const refs = new Set(payload.blobs?.map((b) => b.ref));
    for (const signal of payload.signals as readonly { blobRefs?: readonly string[] }[]) {
      for (const ref of signal.blobRefs ?? []) {
        expect(ref).toMatch(/^[a-f0-9]{64}$/);
        expect(refs).toContain(ref);
      }
    }
  });

  it('computes uniqueness consistently', () => {
    const u = report.uniqueness;
    expect(u).not.toBeNull();
    if (!u) return;
    expect(u.os).toBe(PERSONAS[persona].os);
    expect(u.oneIn).toBe(oneInFor(u.sampleSize, u.matches));
    const rarity = u.rarestSignals.map((s) => s.oneIn);
    expect(rarity).toEqual([...rarity].sort((a, b) => b - a));
    for (const value of rarity) expect(value).toBeLessThanOrEqual(u.oneIn);
  });

  it('produces a schema-valid re-visit result', () => {
    const result = generateRevisitResult(persona, 'rt_example01', 42);
    expect(validateRevisitResult(result), errorsOf(validateRevisitResult)).toBe(true);
    expect(result.outcome).toBe(PERSONAS[persona].revisit);
  });
});

describe('generateReport', () => {
  it('is deterministic for a persona, seed and time', () => {
    expect(generateReport('windows-chrome', { seed: 1 })).toEqual(
      generateReport('windows-chrome', { seed: 1 }),
    );
  });

  it('keeps client-stack values across sessions and varies per-session ones', () => {
    const a = generateReport('windows-chrome', { seed: 1 });
    const b = generateReport('windows-chrome', { seed: 2 });
    const ja4 = (r: VisitorReport) =>
      r.network?.tls.status === 'ok' ? r.network.tls.value.ja4 : '';
    expect(ja4(a)).toBe(ja4(b));
    expect(a.sessionId).not.toBe(b.sessionId);
  });

  it('changes the canvas hash per call only for noisy browsers', () => {
    const hash = (persona: 'windows-chrome' | 'macos-safari', seed: number) => {
      const canvas = generateReport(persona, { seed }).browser?.canvas;
      return canvas?.status === 'ok' ? canvas.value.hash : '';
    };
    expect(hash('windows-chrome', 1)).toBe(hash('windows-chrome', 2));
    expect(hash('macos-safari', 1)).not.toBe(hash('macos-safari', 2));
  });

  it('leaves layers that have not arrived as null', () => {
    const report = generateReport('android-chrome', { layers: ['network'] });
    expect(report.network).not.toBeNull();
    expect(pendingLayers(report)).toEqual(['browser', 'verdicts', 'uniqueness', 'adapters']);
    expect(isComplete(report)).toBe(false);
    expect(isComplete(generateReport('android-chrome'))).toBe(true);
  });

  it('derives verdicts from the rules that fired', () => {
    const outcome = (persona: (typeof PERSONA_IDS)[number], kind: 'bot' | 'spoofing' | 'privacy') =>
      generateReport(persona).verdicts?.[kind].outcome;
    expect(outcome('windows-chrome', 'bot')).toBe('not-detected');
    expect(outcome('windows-chrome', 'spoofing')).toBe('not-detected');
    expect(outcome('windows-chrome', 'privacy')).toBe('not-detected');
    expect(outcome('headless-bot', 'bot')).toBe('detected');
    expect(outcome('antidetect', 'spoofing')).toBe('detected');
    expect(outcome('brave-vpn', 'privacy')).toBe('detected');
    // One medium spoofing hit (the VPN exit's TCP stack) is "suspected" under verdicts-v1.
    expect(outcome('brave-vpn', 'spoofing')).toBe('suspected');
    expect(generateReport('brave-vpn').verdicts?.privacy.labels).toEqual(['vpn', 'brave-farbling']);
    expect(generateReport('headless-bot').verdicts?.bot.labels).toEqual([
      'webdriver',
      'headless-chrome',
      'datacenter',
    ]);
    expect(generateReport('antidetect').verdicts?.spoofing.labels).toEqual(['antidetect-browser']);
  });

  it('follows verdicts-v1: no confidence, evidence by severity then rule id', () => {
    const rank = { high: 3, medium: 2, low: 1, info: 0 } as const;
    for (const persona of PERSONA_IDS) {
      for (const verdict of Object.values(generateReport(persona).verdicts ?? {})) {
        expect(verdict.confidence).toBeNull();
        const order = verdict.evidence.map((e) => [rank[e.severity], e.ruleId] as const);
        const sorted = [...order].sort((a, b) => b[0] - a[0] || a[1].localeCompare(b[1]));
        expect(order).toEqual(sorted);
      }
    }
  });

  it('fills session addresses into the WebRTC finding', () => {
    const report = generateReport('antidetect', { seed: 5 });
    const hit = report.verdicts?.privacy.evidence.find((e) => e.finding === 'srflx-differs');
    const ip = report.network?.ip.status === 'ok' ? report.network.ip.value.address : null;
    const rtc =
      report.network?.webrtc.status === 'ok' ? report.network.webrtc.value.publicIp : null;
    expect(hit?.params).toEqual({ httpIp: ip, srflx: [rtc] });
    expect(ip).not.toBe(rtc);
  });

  it('keeps "one in N" exact and leaves rounding to the display', () => {
    const u = generateReport('macos-safari').uniqueness;
    expect(u?.oneIn).toBe((9874 + 1) / (3 + 1));
    expect(Number.isInteger(u?.oneIn)).toBe(false);
  });

  it('marks B and C adapters as models and never emits grade D', () => {
    const adapters = generateReport('windows-chrome').adapters ?? [];
    expect(adapters.map((a) => a.id)).toEqual(
      expect.arrayContaining(['fingerprintjs', 'thumbmarkjs', 'ja4', 'akamai-h2']),
    );
    for (const adapter of adapters) expect(['A', 'B', 'C']).toContain(adapter.fidelity);
    expect(adapters.some((a) => a.fidelity === 'B')).toBe(true);
    expect(adapters.some((a) => a.fidelity === 'C')).toBe(true);
  });

  it('reports a blocked measurement as missing with a reason', () => {
    const webrtc = generateReport('brave-vpn').network?.webrtc;
    expect(webrtc).toMatchObject({ status: 'missing', reason: 'blocked', signals: ['media.ice'] });
  });
});
