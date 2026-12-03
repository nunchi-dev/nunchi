/**
 * The robots.txt checks after a visit have a budget of origins and time (review finding
 * radar-r2-3): a page that sends the browser through many origins, each with a slow robots.txt,
 * cannot hold a crawl worker for long. The CNAME lookups after a visit have one too.
 */

import { describe, expect, it } from 'vitest';
import type { DocumentFrame, FrameRecord } from '../../src/frames.ts';
import type { RobotsDecision } from '../../src/robots.ts';
import {
  CNAME_LIMITS,
  checkReachedPages,
  classificationPages,
  lookupCnames,
  POSTCHECK_LIMITS,
} from '../../src/visit.ts';

/** A robots.txt checker that allows everything after `ms`, and records what it was asked. */
function allowingAfter(ms: number, calls: string[]) {
  return {
    check: async (url: string): Promise<RobotsDecision> => {
      calls.push(url);
      await new Promise((resolve) => setTimeout(resolve, ms));
      return { allowed: true, reason: 'rules', url };
    },
  };
}

const trap = (n: number) => Array.from({ length: n }, (_, i) => `https://r${i}.trap.test/`);

describe('robots.txt checks after a visit', () => {
  it('has bounds on time and origins by default', () => {
    expect(POSTCHECK_LIMITS.budgetMs).toBeLessThanOrEqual(60_000);
    expect(POSTCHECK_LIMITS.maxOrigins).toBeLessThanOrEqual(100);
  });

  it('gives up, and so refuses the evidence, when the checks take too long in all', async () => {
    const calls: string[] = [];
    const started = Date.now();
    const refusal = await checkReachedPages(allowingAfter(150, calls), trap(40), {
      perCheckMs: 1000,
      budgetMs: 400,
      maxOrigins: 100,
    });
    expect(Date.now() - started).toBeLessThan(900);
    expect(refusal).toMatchObject({
      allowed: false,
      reason: 'unreachable',
      error: 'robots.txt checks of the pages the visit reached took longer than 400 ms in all',
    });
    expect(calls.length).toBeLessThanOrEqual(4);
  });

  it('refuses a visit that reached more origins than it may check', async () => {
    const calls: string[] = [];
    const refusal = await checkReachedPages(allowingAfter(0, calls), trap(10), {
      perCheckMs: 1000,
      budgetMs: 10_000,
      maxOrigins: 5,
    });
    expect(refusal).toMatchObject({
      allowed: false,
      reason: 'unreachable',
      url: 'https://r5.trap.test/',
      error: expect.stringContaining('more than 5 origins'),
    });
    expect(calls).toHaveLength(5);
  });

  it('counts an origin once and skips what is not a web page', async () => {
    const calls: string[] = [];
    const urls = [
      'https://a.test/',
      'https://a.test/x',
      'https://a.test/y',
      'http://a.test/',
      'about:blank',
      'not a url',
    ];
    expect(
      await checkReachedPages(allowingAfter(0, calls), urls, {
        perCheckMs: 1000,
        budgetMs: 10_000,
        maxOrigins: 2,
      }),
    ).toBeUndefined();
    expect(calls).toEqual(urls.slice(0, 4));
  });

  it('returns the first refusal, and bounds each check', async () => {
    const robots = {
      check: async (url: string): Promise<RobotsDecision> =>
        url.includes('/private')
          ? { allowed: false, reason: 'rules', url }
          : { allowed: true, reason: 'rules', url },
    };
    expect(
      await checkReachedPages(robots, ['https://a.test/', 'https://a.test/private/x']),
    ).toEqual({ allowed: false, reason: 'rules', url: 'https://a.test/private/x' });
    const never = { check: () => new Promise<RobotsDecision>(() => {}) };
    expect(
      await checkReachedPages(never, ['https://a.test/'], {
        perCheckMs: 50,
        budgetMs: 10_000,
        maxOrigins: 5,
      }),
    ).toEqual({
      allowed: false,
      reason: 'unreachable',
      url: 'https://a.test/',
      error: 'robots.txt check timed out',
    });
  });
});

describe('CNAME lookups after a visit', () => {
  const hosts = Array.from({ length: 12 }, (_, i) => `h${i}.shop.test`);

  it('has bounds on time and hosts by default', () => {
    expect(CNAME_LIMITS.budgetMs).toBeLessThanOrEqual(60_000);
    expect(CNAME_LIMITS.maxHosts).toBeLessThanOrEqual(100);
  });

  // Review finding radar-r4-2: a script is classified against the top-level page that held its
  // document, so the same-site hosts of each such page are looked up, not only of the last one.
  it('looks up hosts for every top-level page a script can be classified against', () => {
    const frames: FrameRecord[] = [
      // The visited tab: the target, a page of its site (not a change of site), then a vendor.
      { page: 0, urls: ['https://shop.test/', 'https://pay.vendor.test/'] },
      {
        page: 0,
        parent: 0,
        containerEntry: 0,
        container: 'https://www.shop.test/cart',
        top: 'https://www.shop.test/cart',
        urls: ['https://widget.vendor.test/'],
      },
      // A popup whose document is a blob: of the site, then a blank page.
      { page: 1, urls: ['blob:https://promo.shop.test/0f1e', 'about:blank'] },
    ];
    const documents: DocumentFrame[] = [
      { id: 'a', frame: 0, entry: 0, url: 'https://m.shop.test/landing' },
      { id: 'b', frame: 1, entry: 0, url: 'https://widget.vendor.test/' },
    ];
    expect(
      classificationPages('https://shop.test/', 'https://pay.vendor.test/done', frames, documents),
    ).toEqual([
      'https://shop.test/',
      'https://pay.vendor.test/done',
      'https://pay.vendor.test/',
      'https://www.shop.test/cart',
      'https://promo.shop.test/',
      'https://m.shop.test/landing',
    ]);
    expect(classificationPages('https://shop.test/', undefined, [], [])).toEqual([
      'https://shop.test/',
    ]);
  });

  it('stops at the host limit and counts the hosts it left', async () => {
    const asked: string[] = [];
    const result = await lookupCnames(
      hosts,
      async (host) => {
        asked.push(host);
        return host === 'h1.shop.test' ? ['edge.vendor.test'] : [];
      },
      { perHostMs: 1000, budgetMs: 10_000, maxHosts: 3 },
    );
    expect(result).toEqual({
      cnames: { 'h1.shop.test': ['edge.vendor.test'] },
      unchecked: hosts.slice(3),
    });
    expect(asked).toEqual(hosts.slice(0, 3));
  });

  it('stops when the lookups take too long in all, and bounds each one', async () => {
    const started = Date.now();
    const slow = await lookupCnames(
      hosts,
      () => new Promise((resolve) => setTimeout(() => resolve(['x.test']), 150)),
      { perHostMs: 1000, budgetMs: 400, maxHosts: 100 },
    );
    expect(Date.now() - started).toBeLessThan(900);
    expect(slow.unchecked.length).toBeGreaterThanOrEqual(8);
    const never = await lookupCnames(['a.shop.test'], () => new Promise(() => {}), {
      perHostMs: 50,
      budgetMs: 10_000,
      maxHosts: 5,
    });
    expect(never).toEqual({ cnames: {}, unchecked: ['a.shop.test'] });
  });

  // Review finding radar-r3-5: a lookup cut short is not "no CNAME".
  it('lists a host whose lookup was cut short as unchecked, not as having no CNAME', async () => {
    const five = ['h1.shop.test', 'h2.shop.test', 'h3.shop.test', 'h4.shop.test', 'h5.shop.test'];
    const slowDns = (host: string) =>
      new Promise<string[]>((resolve) =>
        setTimeout(() => resolve(host === 'h3.shop.test' ? ['edge.vendor.test'] : []), 150),
      );
    // h1 and h2 use 300 ms of 400; h3, a CNAME to a vendor, is cut after the 100 ms left.
    const result = await lookupCnames(five, slowDns, {
      perHostMs: 1000,
      budgetMs: 400,
      maxHosts: 50,
    });
    expect(result).toEqual({
      cnames: {},
      unchecked: ['h3.shop.test', 'h4.shop.test', 'h5.shop.test'],
    });
    // A lookup longer than the per-host limit is unchecked too; a failed one is no CNAME.
    const mixed = await lookupCnames(
      ['slow.shop.test', 'broken.shop.test', 'edge.shop.test'],
      async (host) => {
        if (host === 'broken.shop.test') throw new Error('SERVFAIL');
        if (host === 'slow.shop.test') {
          await new Promise((resolve) => setTimeout(resolve, 200));
          return ['edge.vendor.test'];
        }
        return ['edge.vendor.test'];
      },
      { perHostMs: 50, budgetMs: 10_000, maxHosts: 50 },
    );
    expect(mixed).toEqual({
      cnames: { 'edge.shop.test': ['edge.vendor.test'] },
      unchecked: ['slow.shop.test'],
    });
  });
});
