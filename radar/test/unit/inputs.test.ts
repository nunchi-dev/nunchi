import { describe, expect, it } from 'vitest';
import { crawl } from '../../src/crawl.ts';
import { isLocalOnlyHost, remoteTargets, toTargets } from '../../src/targets.ts';
import { parseSiteList, selectEntries } from '../../src/tranco.ts';

describe('parseSiteList (Tranco format)', () => {
  it('reads rank,domain lines and skips headers, comments, junk and duplicates', () => {
    const text = [
      'rank,domain',
      '# comment',
      '1,google.com',
      '2,Example.ORG.',
      '3,bad domain',
      '4,google.com',
      '',
      '5,xn--bcher-kva.example\r',
      'x,ignored.com',
    ].join('\n');
    expect(parseSiteList(text)).toEqual([
      { rank: 1, domain: 'google.com' },
      { rank: 2, domain: 'example.org' },
      { rank: 5, domain: 'xn--bcher-kva.example' },
    ]);
  });

  it('selects a window of the list', () => {
    const entries = parseSiteList('1,a.com\n2,b.com\n3,c.com\n4,d.com');
    expect(selectEntries(entries, { top: 2, offset: 1 }).map((e) => e.domain)).toEqual([
      'b.com',
      'c.com',
    ]);
    expect(selectEntries(entries, {})).toHaveLength(4);
  });
});

describe('targets', () => {
  it('builds URLs from the template', () => {
    expect(toTargets([{ rank: 1, domain: 'a.com' }], 'https://{domain}/')).toEqual([
      { rank: 1, domain: 'a.com', url: 'https://a.com/' },
    ]);
    expect(() => toTargets([], 'https://example.com/')).toThrow(/\{domain\}/);
    expect(() => toTargets([{ rank: 1, domain: 'a.com' }], 'ftp://{domain}/')).toThrow();
  });

  it('treats loopback, private and reserved test names as local', () => {
    for (const host of [
      'localhost',
      'site-001.example',
      'cdn.vendor.test',
      'x.invalid',
      '127.0.0.1',
      '10.0.0.5',
    ]) {
      expect(isLocalOnlyHost(host), host).toBe(true);
    }
    for (const host of ['example.com', 'aliexpress.com', '8.8.8.8']) {
      expect(isLocalOnlyHost(host), host).toBe(false);
    }
  });

  it('lists the targets that would reach the internet', () => {
    const targets = toTargets(
      [
        { rank: 1, domain: 'site-001.example' },
        { rank: 2, domain: 'example.com' },
      ],
      'https://{domain}/',
    );
    expect(remoteTargets(targets).map((t) => t.domain)).toEqual(['example.com']);
  });

  it('refuses to crawl remote targets without --allow-remote, before starting a browser', async () => {
    await expect(
      crawl({
        targets: toTargets([{ rank: 1, domain: 'example.com' }], 'https://{domain}/'),
        outDir: 'unused',
        concurrency: 1,
        timeoutMs: 1000,
        settleMs: 0,
        allowRemote: false,
        respectRobots: true,
        headless: true,
        vendors: [],
        blocklistFiles: [],
        list: {},
      }),
    ).rejects.toThrow(/--allow-remote/);
  });
});
