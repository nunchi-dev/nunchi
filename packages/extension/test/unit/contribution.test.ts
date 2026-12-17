import { describe, expect, it } from 'vitest';
import { analyze } from '../../src/core/analyze.ts';
import { disabledSink, toAnonymousContribution } from '../../src/core/contribution.ts';
import { DETECTOR_VERSION } from '../../src/core/version.ts';
import { event, hiddenAudio } from './builders.ts';

const PAGE = 'https://www.shop.example.co.uk/cart?session=secret#pay';

function findings() {
  return analyze({
    pageUrl: PAGE,
    events: [
      ...hiddenAudio(),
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

  it('attributes inline code of a cross-site frame to the frame site, not to the page', () => {
    const frame = 'https://widget.frames.example/challenge.html';
    const findings = analyze({
      pageUrl: PAGE,
      events: [
        event(
          'canvas.readback',
          {
            canvas: 1,
            method: 'toDataURL',
            context: '2d',
            width: 220,
            height: 30,
            text: true,
            connected: false,
            offscreen: false,
          },
          { script: frame, doc: { id: 'frame', url: frame, top: false } },
        ),
      ],
    });
    expect(findings[0]?.scripts[0]?.inline).toBe(true);
    const contribution = toAnonymousContribution({ url: PAGE, findings }, new Date());
    expect(contribution?.findings[0]?.scriptSites).toEqual(['frames.example']);
  });

  // Review finding extension-docs-r2-5: frames the page fills itself have no site of their own.
  it('counts code of about:srcdoc, about:blank and blob: documents of the page as inline', () => {
    const canvas = {
      canvas: 1,
      method: 'toDataURL',
      context: '2d',
      width: 220,
      height: 30,
      text: true,
      connected: false,
      offscreen: false,
    };
    const sitesOf = (url: string) => {
      const doc = { id: url, url, top: false };
      const found = analyze({
        pageUrl: PAGE,
        events: [event('canvas.readback', canvas, { script: url, doc })],
      });
      expect(found[0]?.scripts[0]?.inline, url).toBe(true);
      return toAnonymousContribution({ url: PAGE, findings: found }, new Date())?.findings[0]
        ?.scriptSites;
    };
    for (const url of ['about:srcdoc', 'about:blank', 'blob:https://www.shop.example.co.uk/6f1c']) {
      expect(sitesOf(url), url).toEqual(['inline']);
    }
    // A blob: document made by another site belongs to that site.
    expect(sitesOf('blob:https://cdn.frames.example/1a2b')).toEqual(['frames.example']);
  });

  // Issue #64: a blank or srcdoc document is the site's of the origin it has.
  it('gives the code of a blank or srcdoc document to the site of its origin', () => {
    const canvas = {
      canvas: 1,
      method: 'toDataURL',
      context: '2d',
      width: 220,
      height: 30,
      text: true,
      connected: false,
      offscreen: false,
    };
    const sitesOf = (url: string, origin: string, docUrl = url) => {
      const doc = { id: '0123456789abcdef', url: docUrl, top: false, origin };
      const found = analyze({
        pageUrl: PAGE,
        events: [event('canvas.readback', canvas, { script: url, doc })],
      });
      return toAnonymousContribution({ url: PAGE, findings: found }, new Date())?.findings[0]
        ?.scriptSites;
    };
    for (const url of ['about:srcdoc', 'about:blank']) {
      expect(sitesOf(url, 'https://www.shop.example.co.uk'), url).toEqual(['inline']);
      expect(sitesOf(url, 'https://widget.frames.example'), url).toEqual(['frames.example']);
      expect(sitesOf(url, 'null'), url).toEqual(['unknown']);
      // Reported by the frame that made it (a realm the observer reached through that frame).
      expect(
        sitesOf(url, 'https://widget.frames.example', 'https://widget.frames.example/w.html'),
        url,
      ).toEqual(['frames.example']);
      expect(sitesOf(url, 'https://www.shop.example.co.uk', PAGE), url).toEqual(['inline']);
    }
  });

  it('does not name the customer of a shared host', () => {
    const contribution = toAnonymousContribution(
      { url: 'https://jane-doe.github.io/', findings: findings() },
      new Date(),
    );
    expect(contribution?.site).toBe('github.io');
    expect(JSON.stringify(contribution)).not.toContain('jane-doe');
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
