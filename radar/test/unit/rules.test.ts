import { describe, expect, it } from 'vitest';
import { Blocklist, parseRule } from '../../src/blocklist.ts';
import { blockedTarget } from '../../src/network-policy.ts';
import { decideRobots, parseRobots, robotsAllows } from '../../src/robots.ts';
import { classifyServing, sameSiteSubhosts } from '../../src/serving.ts';
import { DEFAULT_VENDORS, VendorMatcher, validateVendorRules } from '../../src/vendors.ts';

describe('robots.txt', () => {
  const text = `
User-agent: *
Disallow: /private
Allow: /private/ok$

User-agent: NunchiRadar
User-agent: OtherBot
Disallow: /
Allow: /$
`;

  it('picks the most specific group and the longest matching rule', () => {
    const groups = parseRobots(text);
    expect(robotsAllows(groups, 'NunchiRadar', '/')).toBe(true);
    expect(robotsAllows(groups, 'NunchiRadar', '/page')).toBe(false);
    expect(robotsAllows(groups, 'SomeBot', '/')).toBe(true);
    expect(robotsAllows(groups, 'SomeBot', '/private/x')).toBe(false);
    expect(robotsAllows(groups, 'SomeBot', '/private/ok')).toBe(true);
  });

  it('handles wildcards, empty disallow and comments', () => {
    const groups = parseRobots('User-agent: * # all\nDisallow:\nDisallow: /*.php$');
    expect(robotsAllows(groups, 'NunchiRadar', '/')).toBe(true);
    expect(robotsAllows(groups, 'NunchiRadar', '/index.php')).toBe(false);
    expect(robotsAllows(groups, 'NunchiRadar', '/index.php?x')).toBe(true);
  });

  it('follows RFC 9309 for missing and unreachable files', () => {
    expect(decideRobots(404, undefined, 'NunchiRadar', '/')).toEqual({
      allowed: true,
      status: 404,
      reason: 'missing',
    });
    expect(decideRobots(503, undefined, 'NunchiRadar', '/').allowed).toBe(false);
    expect(decideRobots(undefined, undefined, 'NunchiRadar', '/')).toEqual({
      allowed: false,
      reason: 'unreachable',
    });
    expect(decideRobots(200, 'User-agent: *\nDisallow: /', 'NunchiRadar', '/').allowed).toBe(false);
  });
});

describe('block lists (Adblock Plus subset)', () => {
  const list = new Blocklist(
    'test',
    [
      '! comment',
      '[Adblock Plus 2.0]',
      '||tracker.example^',
      '||cdn.vendor.test/fp/*$script,third-party',
      '/collect.js|',
      '@@||tracker.example/allowed.js',
      '||ads.example^$image',
      '||only-on.example^$domain=shop.example|~blog.shop.example',
      'example.com##.banner',
      '/regex.*/',
    ].join('\n'),
  );

  it('counts only the network rules it can evaluate for scripts', () => {
    expect(list.ruleCount).toBe(5);
  });

  it('matches domain anchors including subdomains and the separator', () => {
    expect(list.matchScript('https://tracker.example/a.js', 'https://shop.example/')).toEqual({
      blocked: true,
      rule: '||tracker.example^',
    });
    expect(
      list.matchScript('https://sub.tracker.example:8443/a.js', 'https://shop.example/').blocked,
    ).toBe(true);
    expect(
      list.matchScript('https://tracker.example.org/a.js', 'https://shop.example/').blocked,
    ).toBe(false);
    expect(
      list.matchScript('https://nottracker.example/a.js', 'https://shop.example/').blocked,
    ).toBe(false);
  });

  it('honours exceptions, third-party and domain options', () => {
    expect(list.matchScript('https://tracker.example/allowed.js', 'https://shop.example/')).toEqual(
      {
        blocked: false,
        rule: '@@||tracker.example/allowed.js',
      },
    );
    expect(
      list.matchScript('https://cdn.vendor.test/fp/x.js', 'https://shop.example/').blocked,
    ).toBe(true);
    expect(
      list.matchScript('https://cdn.vendor.test/fp/x.js', 'https://www.vendor.test/').blocked,
    ).toBe(false);
    expect(list.matchScript('https://only-on.example/a.js', 'https://shop.example/').blocked).toBe(
      true,
    );
    expect(
      list.matchScript('https://only-on.example/a.js', 'https://blog.shop.example/').blocked,
    ).toBe(false);
    expect(list.matchScript('https://only-on.example/a.js', 'https://other.example/').blocked).toBe(
      false,
    );
  });

  it('matches end anchors and ignores rules for other resource types', () => {
    expect(
      list.matchScript('https://any.example/js/collect.js', 'https://shop.example/').blocked,
    ).toBe(true);
    expect(
      list.matchScript('https://any.example/js/collect.js?v=1', 'https://shop.example/').blocked,
    ).toBe(false);
    expect(list.matchScript('https://ads.example/a.js', 'https://shop.example/').blocked).toBe(
      false,
    );
  });

  it('skips cosmetic, regular-expression and unsupported rules', () => {
    expect(parseRule('example.com##.banner')).toBeUndefined();
    expect(parseRule('/ads[0-9]+/')).toBeUndefined();
    expect(parseRule('||x.example^$redirect=noop.js')).toBeUndefined();
    expect(parseRule('||x.example^$~script')).toBeUndefined();
    expect(parseRule('||x.example^$~image')).toBeDefined();
  });
});

describe('vendors', () => {
  const matcher = new VendorMatcher([
    ...DEFAULT_VENDORS,
    { id: 'sig', name: 'Signature', codeIncludes: ['__unique_marker__'], source: 'test' },
  ]);

  it('matches published hosts and URL patterns', () => {
    expect(matcher.byLocation('https://fpnpmcdn.net/v3/abc/loader.js')).toEqual({
      id: 'fingerprintjs',
      name: 'FingerprintJS',
      matchedBy: 'host',
    });
    expect(matcher.byLocation('https://www.shop.example/akam/13/abc')).toMatchObject({
      id: 'akamai',
      matchedBy: 'url-pattern',
    });
    expect(
      matcher.byLocation('https://assets.example/AWSC/fireyejs/1.231.69/fireyejs.js')?.id,
    ).toBe('alibaba-awsc');
    expect(matcher.byLocation('https://example.com/app.js')).toBeUndefined();
  });

  it('matches code signatures', () => {
    expect(matcher.byCode('var x = "__unique_marker__";')?.matchedBy).toBe('code-signature');
  });

  it('validates rule files', () => {
    expect(validateVendorRules([{ id: 'a', name: 'A', hosts: ['A.test'], source: 's' }])).toEqual([
      { id: 'a', name: 'A', hosts: ['a.test'], source: 's' },
    ]);
    expect(() => validateVendorRules({})).toThrow();
    expect(() => validateVendorRules([{ id: 'a', name: 'A', source: 's' }])).toThrow(/no hosts/);
    expect(() => validateVendorRules([{ id: 'a', name: 'A', hosts: [''], source: 's' }])).toThrow();
  });
});

describe('serving', () => {
  const page = 'https://www.shop.example.co.uk/';

  it('classifies inline, same host, same site, CNAME and third-party scripts', () => {
    expect(classifyServing(page, page, true, {})).toBe('inline');
    expect(classifyServing('https://www.shop.example.co.uk/a.js', page, false, {})).toBe(
      'first-party',
    );
    expect(classifyServing('https://static.shop.example.co.uk/a.js', page, false, {})).toBe(
      'first-party-subdomain',
    );
    expect(
      classifyServing('https://metrics.shop.example.co.uk/a.js', page, false, {
        'metrics.shop.example.co.uk': ['edge.vendor.test'],
      }),
    ).toBe('cname-cloaked');
    expect(classifyServing('https://cdn.vendor.test/a.js', page, false, {})).toBe('third-party');
    expect(classifyServing('https://example.co.uk/a.js', page, false, {})).toBe(
      'first-party-subdomain',
    );
    expect(classifyServing('https://other.co.uk/a.js', page, false, {})).toBe('third-party');
  });

  it('lists same-site hosts worth a CNAME lookup', () => {
    expect(
      sameSiteSubhosts(
        [page, 'https://static.shop.example.co.uk/a.js', 'https://cdn.vendor.test/b.js', 'data:,x'],
        page,
      ),
    ).toEqual(['static.shop.example.co.uk']);
  });
});

describe('network policy', () => {
  it('blocks local targets unless allowed', () => {
    const policy = { allowHosts: ['allowed.localhost'] };
    expect(blockedTarget('http://127.0.0.1:8080/', policy)).toBe('loopback');
    expect(blockedTarget('ws://192.168.1.1/', policy)).toBe('private');
    expect(blockedTarget('http://printer.local/', policy)).toBe('mdns');
    expect(blockedTarget('http://api.allowed.localhost/', policy)).toBeUndefined();
    expect(blockedTarget('https://example.com/', policy)).toBeUndefined();
  });
});
