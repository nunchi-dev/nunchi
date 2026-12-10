import { inflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { i18n } from '../src/i18n/index.js';
import { generateReport } from '../src/mock/generate.js';
import {
  allShareCards,
  BUCKETS,
  bucketFor,
  bucketLabel,
  escapeXml,
  ogImagePath,
  parseSharePath,
  renderCardSvg,
  shareCardFrom,
  sharePath,
  shareUrl,
} from '../src/share/card.js';
import { crc32, ogHeadline, renderOgPng } from '../src/share/og-png.js';
import { renderSharePage } from '../src/share/page.js';

describe('share card', () => {
  it('rounds "1 in N" down to a bucket', () => {
    expect(bucketFor(48_211).key).toBe('10k');
    expect(bucketFor(10_000).key).toBe('10k');
    expect(bucketFor(9_999).key).toBe('1k');
    expect(bucketFor(5_000_000).key).toBe('1m');
    expect(bucketFor(9).key).toBe('1');
    expect(bucketFor(1).key).toBe('1');
  });

  it('carries only the operating system and the bucket, never the fingerprint', () => {
    const report = generateReport('windows-chrome', { seed: 9 });
    const uniqueness = report.uniqueness;
    if (!uniqueness) throw new Error('missing uniqueness');
    const card = shareCardFrom(uniqueness);
    expect(card).toEqual({ os: 'windows', bucket: '10k' });
    const url = shareUrl('https://demo.example/', card, 'ko');
    expect(url).toBe('https://demo.example/s/ko/windows-10k/');
    for (const secret of [
      report.sessionId,
      String(uniqueness.oneIn),
      String(uniqueness.sampleSize),
    ])
      expect(url).not.toContain(secret);
  });

  it('round-trips every share path and rejects anything else', () => {
    for (const card of allShareCards()) {
      expect(parseSharePath(sharePath(card, 'en'))).toEqual({ locale: 'en', card });
      expect(ogImagePath(card)).toMatch(/^\/og\/[a-z]+-[0-9a-z]+\.png$/);
    }
    expect(allShareCards()).toHaveLength(8 * BUCKETS.length);
    expect(parseSharePath('/s/fr/windows-10k/')).toBeNull();
    expect(parseSharePath('/s/en/beos-10k/')).toBeNull();
    expect(parseSharePath('/s/en/windows-7k/')).toBeNull();
  });

  it('labels buckets for each locale', () => {
    expect(bucketLabel(i18n('en'), '10k')).toBe('10,000+');
    expect(bucketLabel(i18n('ko'), '1')).toBe('<10');
  });

  it('escapes text in the SVG card', () => {
    expect(escapeXml(`<a href="x">&'</a>`)).toBe(
      '&lt;a href=&quot;x&quot;&gt;&amp;&apos;&lt;/a&gt;',
    );
    const svg = renderCardSvg(i18n('en'), { os: 'linux', bucket: '1m' }, 'demo.example<script>');
    expect(svg).toContain('1 in 1,000,000+');
    expect(svg).toContain('demo.example&lt;script&gt;');
    expect(svg).not.toContain('<script>');
    expect(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"')).toBe(true);
  });
});

describe('share pages', () => {
  it('carry Open Graph tags with absolute URLs and a strict CSP', () => {
    const page = renderSharePage(i18n('ko'), { os: 'macos', bucket: '1k' }, 'https://demo.example');
    expect(page.fileName).toBe('s/ko/macos-1k/index.html');
    expect(page.html).toContain('<html lang="ko">');
    expect(page.html).toContain(
      '<meta property="og:image" content="https://demo.example/og/macos-1k.png">',
    );
    expect(page.html).toContain(
      '<meta property="og:url" content="https://demo.example/s/ko/macos-1k/">',
    );
    expect(page.html).toContain("default-src 'none'");
    expect(page.html).not.toMatch(/<script/i);
  });

  it('omit og:url when no public origin is configured', () => {
    const page = renderSharePage(i18n('en'), { os: 'other', bucket: '1' }, '');
    expect(page.html).not.toContain('og:url');
    expect(page.html).toContain('content="/og/other-1.png"');
    expect(page.html).toContain('1 in &lt;10');
  });
});

function parsePng(png: Uint8Array) {
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  const chunks: { type: string; data: Uint8Array }[] = [];
  for (let offset = 8; offset < png.length; ) {
    const length = view.getUint32(offset);
    const type = String.fromCharCode(...png.subarray(offset + 4, offset + 8));
    const data = png.subarray(offset + 8, offset + 8 + length);
    expect(view.getUint32(offset + 8 + length)).toBe(
      crc32(png.subarray(offset + 4, offset + 8 + length)),
    );
    chunks.push({ type, data });
    offset += 12 + length;
  }
  return chunks;
}

describe('Open Graph PNG', () => {
  const card = { os: 'windows', bucket: '10k' } as const;
  const png = renderOgPng(card);

  it('is a valid 1200×630 RGB PNG', () => {
    expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const chunks = parsePng(png);
    expect(chunks.map((c) => c.type)).toEqual(['IHDR', 'IDAT', 'IEND']);
    const header = new DataView(
      chunks[0]?.data.buffer ?? new ArrayBuffer(0),
      chunks[0]?.data.byteOffset,
    );
    expect([header.getUint32(0), header.getUint32(4)]).toEqual([1200, 630]);
    const raw = inflateSync(chunks[1]?.data ?? new Uint8Array());
    expect(raw.length).toBe((1200 * 3 + 1) * 630);
    // Background in the corner, white headline strokes in the middle band.
    expect([...raw.subarray(1, 4)]).toEqual([16, 19, 26]);
    let white = 0;
    for (let y = 330; y < 440; y++)
      for (let x = 72; x < 900; x++) {
        const o = y * (1200 * 3 + 1) + 1 + x * 3;
        if (raw[o] === 255 && raw[o + 1] === 255 && raw[o + 2] === 255) white++;
      }
    expect(white).toBeGreaterThan(5000);
  });

  it('is deterministic and differs per card', () => {
    expect(renderOgPng(card)).toEqual(png);
    expect(renderOgPng({ os: 'linux', bucket: '10k' })).not.toEqual(png);
  });

  it('has glyphs for every operating system and the widest headline', () => {
    // The build renders all cards; here one per operating system with the longest number.
    for (const each of allShareCards().filter((c) => c.bucket === '1m'))
      expect(renderOgPng(each).length).toBeGreaterThan(1000);
    expect(renderOgPng(null).length).toBeGreaterThan(1000);
  });

  it('writes language-neutral headlines', () => {
    expect(ogHeadline({ os: 'ios', bucket: '1m' })).toBe('1/1,000,000+');
    expect(ogHeadline({ os: 'ios', bucket: '1' })).toBe('1/<10');
  });
});
