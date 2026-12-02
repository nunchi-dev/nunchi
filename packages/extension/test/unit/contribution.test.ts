import { describe, expect, it } from 'vitest';
import { analyze } from '../../src/core/analyze.ts';
import { disabledSink, toAnonymousContribution } from '../../src/core/contribution.ts';
import { DETECTOR_VERSION } from '../../src/core/version.ts';
import { event, silentGraph } from './builders.ts';

const PAGE = 'https://www.shop.example.co.uk/cart?session=secret#pay';

function findings() {
  return analyze({
    pageUrl: PAGE,
    events: [
      event('audio.graph', silentGraph('connect-destination')),
      event('net.request', { url: 'http://192.168.1.20:8080/admin' }, { api: 'fetch' }),
      event('font.local-access', {}),
      event('rtc.peer', { pc: 1, servers: ['stun:stun.tracker.example:3478'] }),
      event('rtc.gather', { pc: 1 }),
    ],
  });
}

describe('toAnonymousContribution', () => {
  it('keeps the site, day, techniques and coarse facts only', () => {
    const contribution = toAnonymousContribution(
      { url: PAGE, findings: findings() },
      new Date('2026-12-02T18:30:00+09:00'),
    );
    expect(contribution).toMatchObject({
      v: 1,
      detectorVersion: DETECTOR_VERSION,
      site: 'example.co.uk',
      date: '2026-12-02',
      techniques: ['audio', 'fonts', 'webrtc', 'local-network'],
    });
    const serialized = JSON.stringify(contribution);
    for (const secret of [
      'session',
      'secret',
      '/cart',
      '192.168',
      'stun.tracker',
      ':8080',
      'line',
    ]) {
      expect(serialized).not.toContain(secret);
    }
    const local = contribution?.findings.find((f) => f.id === 'local-network.request');
    expect(local?.facts).toEqual({ classes: ['private'], apis: ['fetch'], requests: 1 });
    expect(local?.scriptSites).toEqual(['tracker.example']);
  });

  it('refuses pages that are not on the web', () => {
    expect(
      toAnonymousContribution({ url: 'file:///C:/x.html', findings: [] }, new Date()),
    ).toBeUndefined();
  });
});

describe('disabledSink', () => {
  it('is the only sink and never sends', async () => {
    expect(disabledSink.enabled).toBe(false);
    await expect(disabledSink.submit({} as never)).resolves.toBeUndefined();
  });
});
