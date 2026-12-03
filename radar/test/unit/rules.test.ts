import { describe, expect, it } from 'vitest';
import { Blocklist, parseLine, parseRule } from '../../src/blocklist.ts';
import { blockedTarget } from '../../src/network-policy.ts';
import { decideRobots, parseRobots, robotsAllows } from '../../src/robots.ts';
import {
  classifyInline,
  classifyServing,
  type InlineContext,
  sameSiteSubhosts,
} from '../../src/serving.ts';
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

  it('matches the query as part of the path', () => {
    const groups = parseRobots('User-agent: *\nDisallow: /*?session=');
    expect(robotsAllows(groups, 'NunchiRadar', '/page')).toBe(true);
    expect(robotsAllows(groups, 'NunchiRadar', '/page?session=1')).toBe(false);
  });

  it('follows RFC 9309 for missing and unreachable files', () => {
    expect(decideRobots(404, undefined, 'NunchiRadar', '/')).toEqual({
      allowed: true,
      status: 404,
      reason: 'missing',
    });
    expect(decideRobots(503, undefined, 'NunchiRadar', '/').allowed).toBe(false);
    expect(decideRobots(429, undefined, 'NunchiRadar', '/').reason).toBe('unreachable');
    expect(decideRobots(410, undefined, 'NunchiRadar', '/').reason).toBe('missing');
    expect(decideRobots(undefined, undefined, 'NunchiRadar', '/')).toEqual({
      allowed: false,
      reason: 'unreachable',
    });
    expect(decideRobots(200, 'User-agent: *\nDisallow: /', 'NunchiRadar', '/').allowed).toBe(false);
  });
});

describe('block lists (Adblock Plus network rules)', () => {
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
      '/regex[0-9]+\\.js/',
    ].join('\n'),
  );

  it('counts the network rules it evaluates and the ones it ignores', () => {
    expect(list.ruleCount).toBe(7);
    expect(list.ignoredCount).toBe(0);
    const other = new Blocklist(
      't',
      '||a.example^$csp=script-src none\n||b.example^$removeparam=x\n',
    );
    expect([other.ruleCount, other.ignoredCount]).toEqual([0, 2]);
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

  it('matches end anchors, regular expressions and rules for other resource types', () => {
    expect(
      list.matchScript('https://any.example/js/collect.js', 'https://shop.example/').blocked,
    ).toBe(true);
    expect(
      list.matchScript('https://any.example/js/collect.js?v=1', 'https://shop.example/').blocked,
    ).toBe(false);
    expect(list.matchScript('https://ads.example/a.js', 'https://shop.example/').blocked).toBe(
      false,
    );
    expect(list.matchScript('https://x.example/regex42.js', 'https://shop.example/').blocked).toBe(
      true,
    );
    expect(parseRule('example.com##.banner')).toBeUndefined();
    expect(parseRule('/ads[0-9]+/')?.regex.source).toBe('ads[0-9]+');
  });

  // Rule shapes from EasyPrivacy that the first parser dropped (review finding radar-3).
  describe('rules the first parser dropped', () => {
    const page = 'https://www.shop.example/';

    it('treats multi-segment path rules as patterns, not regular expressions', () => {
      const paths = new Blocklist('p', '/akam/13/*\n/fp/tags.js\n/_vercel/insights/script.js\n');
      expect(paths.ruleCount).toBe(3);
      expect(paths.matchScript('https://www.shop.example/akam/13/5a1b2c3d', page)).toEqual({
        blocked: true,
        rule: '/akam/13/*',
      });
      expect(paths.matchScript('https://www.shop.example/fp/tags.js', page).blocked).toBe(true);
      expect(paths.matchScript('https://www.shop.example/akam/12/x', page).blocked).toBe(false);
    });

    it('reads resource-type options as a union', () => {
      const types = new Blocklist(
        't',
        [
          '||google-analytics.com^$script,third-party,xmlhttprequest',
          '||c.paypal.test^$image,script',
          '||datadome.test^$script',
          '@@||ddbm2.paypal.test.first-party-js.datadome.test^$script,xmlhttprequest,domain=id.venmo.test',
          '||pixel.test^$~script',
        ].join('\n'),
      );
      expect(types.matchScript('https://www.google-analytics.com/analytics.js', page).blocked).toBe(
        true,
      );
      expect(types.matchScript('https://c.paypal.test/x.js', page).blocked).toBe(true);
      expect(types.match('https://c.paypal.test/x.js', page, 'subdocument').blocked).toBe(false);
      // The exception lists script with another type and still applies to scripts.
      expect(
        types.matchScript(
          'https://ddbm2.paypal.test.first-party-js.datadome.test/tags.js',
          'https://id.venmo.test/',
        ),
      ).toEqual({
        blocked: false,
        rule: '@@||ddbm2.paypal.test.first-party-js.datadome.test^$script,xmlhttprequest,domain=id.venmo.test',
      });
      expect(types.matchScript('https://pixel.test/p.js', page).blocked).toBe(false);
      expect(types.match('https://pixel.test/f.html', page, 'subdocument').blocked).toBe(true);
    });

    it('finds rules whose host is only a prefix of the request host', () => {
      const partial = new Blocklist('h', '||adservice.google.\n||tracker.test\n');
      expect(partial.matchScript('https://adservice.google.com/x.js', page)).toEqual({
        blocked: true,
        rule: '||adservice.google.',
      });
      // Without a separator the rule also matches longer host names, as in a blocker.
      expect(partial.matchScript('https://tracker.testing.example/x.js', page).blocked).toBe(true);
    });
  });

  // Variants of radar-3 from review round 2: rule shapes and list combinations a blocker honours.
  describe('rules and lists the round-1 parser got wrong', () => {
    const page = 'https://www.shop.example/';
    const tracker = 'https://cdn.tracker.test/fp.js';

    it('keeps rules without a pattern when other options restrict them', () => {
      for (const line of ['*$script,third-party', '$script,third-party', '*$3p,script']) {
        const list = new Blocklist('g', line);
        expect(list.ruleCount, line).toBe(1);
        expect(list.matchScript(tracker, page), line).toEqual({ blocked: true, rule: line });
        expect(list.matchScript('https://static.shop.example/a.js', page).blocked, line).toBe(
          false,
        );
      }
      // Nothing restricts these: they would block every request on every page.
      for (const line of ['*', '$important', '*$badfilter']) {
        expect(parseLine(line), line).toEqual({ kind: 'ignored', reason: 'matches every URL' });
      }
    });

    it('treats the no-op option _ as no option', () => {
      const list = new Blocklist('n', '||x.test^$script,_\n||y.test^$___,script\n');
      expect([list.ruleCount, list.ignoredCount]).toEqual([2, 0]);
      expect(list.matchScript('https://x.test/a.js', page).blocked).toBe(true);
      expect(list.matchScript('https://y.test/a.js', page).blocked).toBe(true);
    });

    it('cancels a rule whose badfilter differs in case, option order, synonyms or * padding', () => {
      const list = new Blocklist(
        'b',
        [
          '||X.test^',
          '||x.test^$badfilter',
          '||y.test^$script,third-party',
          '||y.test^$3p,script,badfilter',
          '||z.test^$xhr,domain=a.example|b.example',
          '||z.test^*$from=b.example|a.example,xmlhttprequest,badfilter',
          '||Case.test^$match-case',
          '||case.test^$match-case,badfilter',
        ].join('\n'),
      );
      expect(list.matchScript('https://x.test/a.js', page)).toEqual({ blocked: false });
      expect(list.matchScript('https://y.test/a.js', page)).toEqual({ blocked: false });
      // `match-case` keeps the case: only the three others are cancelled.
      expect([list.ruleCount, list.ignoredCount]).toEqual([1, 3]);
    });

    it('lets an important exception beat an important block', () => {
      const list = new Blocklist(
        'i',
        ['||x.test^$important', '@@||x.test/ok.js$important', '@@||x.test/plain.js'].join('\n'),
      );
      expect(list.matchScript('https://x.test/ok.js', page)).toEqual({
        blocked: false,
        rule: '@@||x.test/ok.js$important',
      });
      // An ordinary exception does not.
      expect(list.matchScript('https://x.test/plain.js', page)).toEqual({
        blocked: true,
        rule: '||x.test^$important',
      });
    });

    it('applies only site-specific block rules on a page with a genericblock exception', () => {
      const list = new Blocklist(
        'gb',
        [
          '||tracker.test^',
          '||tracker.test/only-here.js$domain=shop.example',
          '@@||www.shop.example^$genericblock',
        ].join('\n'),
      );
      expect(list.matchScript('https://tracker.test/a.js', page)).toEqual({
        blocked: false,
        rule: '@@||www.shop.example^$genericblock',
      });
      expect(list.matchScript('https://tracker.test/only-here.js', page)).toEqual({
        blocked: true,
        rule: '||tracker.test/only-here.js$domain=shop.example',
      });
      expect(list.matchScript('https://tracker.test/a.js', 'https://other.example/').blocked).toBe(
        true,
      );
      // It is an exception option only.
      expect(parseLine('||x.test^$genericblock')).toEqual({
        kind: 'ignored',
        reason: 'genericblock on a block rule',
      });
    });

    it('evaluates several lists as one engine', () => {
      const lists = (second: string) =>
        new Blocklist([
          { name: 'one', text: '||cdn.vendor.test^$script\n' },
          { name: 'two', text: second },
        ]);
      const fp = 'https://cdn.vendor.test/fp.js';
      const site = 'https://www.site.example/';
      // An exception in one list applies to a rule of another.
      expect(
        lists('@@||cdn.vendor.test/fp.js$script,domain=site.example\n').matchScript(fp, site),
      ).toEqual({ blocked: false, rule: '@@||cdn.vendor.test/fp.js$script,domain=site.example' });
      // So does a badfilter, and the cancelled rule counts as ignored in its own list.
      const cancelled = lists('||cdn.vendor.test^$script,badfilter\n');
      expect(cancelled.matchScript(fp, site)).toEqual({ blocked: false });
      expect(cancelled.name).toBe('one, two');
      expect(cancelled.sources).toEqual([
        { name: 'one', rules: 0, ignored: 1 },
        { name: 'two', rules: 0, ignored: 0 },
      ]);
    });
  });

  // Rule shapes the round-2 parser got wrong (review round 3 of radar-3): the reviewer's cases.
  describe('rules the round-2 parser got wrong', () => {
    const page = 'https://www.shop.example/';
    const fp = 'https://tracker.test/fp.js';
    const engine = (...rules: string[]) => new Blocklist('t', rules.join('\n'));

    it('reads element-hiding options as no restriction next to a network option', () => {
      const cases: [string, string, string, 'script' | 'subdocument'][] = [
        // [block rule, exception, request, type]
        ['||tracker.test^', '@@||www.shop.example^$genericblock,generichide', fp, 'script'],
        ['||tracker.test^', '@@||www.shop.example^$document,elemhide', fp, 'script'],
        ['/fp.js', '@@||tracker.test/fp.js$script,generichide,domain=shop.example', fp, 'script'],
        [
          '||captcha.test^$third-party',
          '@@||captcha.test/frame$subdocument,elemhide',
          'https://captcha.test/frame',
          'subdocument',
        ],
        ['||tracker.test^', '@@||tracker.test^$script,ghide', fp, 'script'],
        ['||tracker.test^', '@@||www.shop.example^$genericblock,specifichide', fp, 'script'],
        ['||tracker.test^', '@@||tracker.test^$script,ehide,shide', fp, 'script'],
      ];
      for (const [block, exception, url, type] of cases) {
        expect(parseLine(exception).kind).toBe('rule');
        expect(engine(block, exception).match(url, page, type)).toEqual({
          blocked: false,
          rule: exception,
        });
      }
      // Across lists as well.
      const lists = new Blocklist([
        { name: 'privacy', text: '||tracker.test^$third-party\n' },
        { name: 'exceptions', text: '@@||shop.example^$generichide,genericblock\n' },
      ]);
      expect(lists.matchScript(fp, page)).toEqual({
        blocked: false,
        rule: '@@||shop.example^$generichide,genericblock',
      });
      // A block rule with a type and an element-hiding option is that block rule.
      expect(engine('||tracker.test^$script,elemhide').matchScript(fp, page).blocked).toBe(true);
    });

    it('does not take a rule with element-hiding options only for a network rule', () => {
      for (const rule of [
        '@@||www.shop.example^$elemhide',
        '@@||www.shop.example^$generichide',
        '@@||www.shop.example^$specifichide,domain=shop.example',
        '||tracker.test^$ghide',
      ]) {
        expect(parseLine(rule)).toEqual({ kind: 'ignored', reason: 'element-hiding options only' });
      }
      const list = engine('||tracker.test^', '@@||www.shop.example^$elemhide');
      expect([list.ruleCount, list.ignoredCount]).toEqual([1, 1]);
      expect(list.matchScript(fp, page)).toEqual({ blocked: true, rule: '||tracker.test^' });
      // badfilter tells the options apart.
      expect(
        engine(
          '||tracker.test^',
          '@@||www.shop.example^$genericblock,generichide',
          '@@||www.shop.example^$generichide,genericblock,badfilter',
        ).matchScript(fp, page),
      ).toEqual({ blocked: true, rule: '||tracker.test^' });
    });

    it('treats letters of either case as part of a token under match-case', () => {
      const foo = engine('||tracker.test/Foo^$match-case');
      expect(foo.matchScript('https://tracker.test/FooBar.js', page)).toEqual({ blocked: false });
      expect(foo.matchScript('https://tracker.test/Foo/x.js', page).blocked).toBe(true);
      expect(foo.matchScript('https://tracker.test/foo/x.js', page).blocked).toBe(false);
      expect(
        engine('||tracker.test/Foo^').matchScript('https://tracker.test/FooBar.js', page),
      ).toEqual({ blocked: false });
      // The index and a scan of every rule agree.
      const url = 'https://tracker.test/collectAll.js';
      const indexed = new Blocklist('i', '/collect^$match-case');
      const scanned = new Blocklist('s', '/collect^$match-case', { index: false });
      expect(indexed.matchScript(url, page)).toEqual({ blocked: false });
      expect(scanned.matchScript(url, page)).toEqual({ blocked: false });
      expect(scanned.matchScript('https://tracker.test/collect?x=1', page).blocked).toBe(true);
    });

    it('counts hosts-file lines as ignored', () => {
      const list = engine('0.0.0.0 tracker.test', '127.0.0.1 cdn.tracker.test', ':: x.test');
      expect([list.ruleCount, list.ignoredCount]).toEqual([0, 3]);
      expect(parseLine('0.0.0.0 tracker.test')).toEqual({
        kind: 'ignored',
        reason: 'hosts-file entry',
      });
      expect(list.matchScript(fp, page)).toEqual({ blocked: false });
    });

    it('matches host names in Unicode by their punycode form', () => {
      const url = 'https://xn--e1afmkfd.xn--p1ai/fp.js';
      expect(engine('||пример.рф^').matchScript(url, page)).toEqual({
        blocked: true,
        rule: '||пример.рф^',
      });
      expect(engine('||ПРИМЕР.рф/fp.js').matchScript(url, page).blocked).toBe(true);
      expect(
        engine('||tracker.test^$domain=пример.рф').matchScript(fp, 'https://xn--e1afmkfd.xn--p1ai/')
          .blocked,
      ).toBe(true);
      // A badfilter in either spelling cancels it.
      expect(
        engine('||пример.рф^', '||xn--e1afmkfd.xn--p1ai^$badfilter').matchScript(url, page),
      ).toEqual({ blocked: false });
    });

    it('decides party with the private section of the Public Suffix List', () => {
      const rule = engine('||d111.cloudfront.net^$third-party');
      const script = 'https://d111.cloudfront.net/fp.js';
      expect(rule.matchScript(script, 'https://d222.cloudfront.net/').blocked).toBe(true);
      expect(rule.matchScript(script, 'https://d111.cloudfront.net/').blocked).toBe(false);
      const first = engine('||a.github.io^$first-party');
      expect(first.matchScript('https://a.github.io/x.js', 'https://b.github.io/').blocked).toBe(
        false,
      );
      expect(
        first.matchScript('https://cdn.a.github.io/x.js', 'https://a.github.io/').blocked,
      ).toBe(true);
    });
  });

  it('applies important, badfilter, page exceptions and stand-in redirects', () => {
    const rules = new Blocklist(
      'm',
      [
        '||cdn.test^$script',
        '@@||cdn.test/ok.js',
        '||cdn.test/ok.js$important',
        '||gone.test^',
        '||gone.test^$badfilter',
        '@@||trusted.example^$document',
        '||stand-in.test/fp.js$script,redirect=noopjs',
        '@@||stand-in.test^$redirect=noopjs',
      ].join('\n'),
    );
    expect(rules.matchScript('https://cdn.test/ok.js', page()).rule).toBe(
      '||cdn.test/ok.js$important',
    );
    expect(rules.matchScript('https://gone.test/a.js', page()).blocked).toBe(false);
    expect(rules.matchScript('https://cdn.test/a.js', 'https://trusted.example/')).toEqual({
      blocked: false,
      rule: '@@||trusted.example^$document',
    });
    expect(rules.matchScript('https://stand-in.test/fp.js', page()).blocked).toBe(true);
    // The badfilter cancels one rule; the redirect exception only cancels a redirect.
    expect([rules.ruleCount, rules.ignoredCount]).toEqual([5, 2]);
  });

  it('supports entity, request-domain, denyallow, strict-party and method options', () => {
    const rules = new Blocklist(
      'o',
      [
        '||analytics.test^$domain=shop.*',
        '/beacon.js$to=collector.test|~ok.collector.test',
        '*$script,denyallow=cdn.shop.example,domain=www.shop.example',
        '||own.test^$strict3p',
        '||post-only.test^$method=post',
      ].join('\n'),
    );
    expect(
      rules.matchScript('https://analytics.test/a.js', 'https://www.shop.co.uk/').blocked,
    ).toBe(true);
    expect(
      rules.matchScript('https://analytics.test/a.js', 'https://www.other.co.uk/').blocked,
    ).toBe(false);
    const news = 'https://news.example/';
    expect(rules.matchScript('https://eu.collector.test/beacon.js', news).blocked).toBe(true);
    expect(rules.matchScript('https://ok.collector.test/beacon.js', news).blocked).toBe(false);
    expect(rules.matchScript('https://other.test/beacon.js', news).blocked).toBe(false);
    expect(rules.matchScript('https://x.example/app.js', 'https://www.shop.example/').blocked).toBe(
      true,
    );
    expect(
      rules.matchScript('https://cdn.shop.example/app.js', 'https://www.shop.example/').blocked,
    ).toBe(false);
    expect(rules.matchScript('https://own.test/a.js', 'https://own.test/').blocked).toBe(false);
    expect(rules.matchScript('https://own.test/a.js', 'https://www.own.test/').blocked).toBe(true);
    expect(rules.ignoredCount).toBe(1);
  });

  it('finds the same rules through its index as by checking every rule', () => {
    const text = [
      '||a.test^',
      '||b.test/path/*.js$script',
      '/ads/banner*',
      '-tracking.js',
      '_pixel_',
      '|https://c.test/x',
      'collect?v=*&tid=',
      '/^https:\\/\\/[a-z]+\\.d\\.test\\//',
      '@@||a.test/allowed^',
      '.gif?ref=',
      '||e.test^$third-party',
      '*$script,domain=f.test',
    ].join('\n');
    const indexed = new Blocklist('i', text);
    const everyRule = new Blocklist('b', text, { index: false });
    const urls = [
      'https://a.test/x.js',
      'https://sub.a.test/allowed/y.js',
      'https://b.test/path/to/z.js',
      'https://img.example/ads/banner_1.js',
      'https://shop.example/js/my-tracking.js',
      'https://shop.example/js/my_pixel_.js',
      'https://c.test/x.js',
      'https://www.example/collect?v=1&tid=UA-1',
      'https://www.d.test/app.js',
      'https://img.example/x.gif?ref=1',
      'https://e.test/e.js',
      'https://noads.example/adsbanner.js',
      'https://g.example/g.js',
    ];
    for (const pageUrl of ['https://shop.example/', 'https://f.test/', 'https://e.test/']) {
      for (const url of urls) {
        for (const type of ['script', 'subdocument'] as const) {
          expect(indexed.match(url, pageUrl, type), `${url} from ${pageUrl} as ${type}`).toEqual(
            everyRule.match(url, pageUrl, type),
          );
        }
      }
    }
  });
});

function page(): string {
  return 'https://www.shop.example/';
}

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

  it('classifies same host, same site, CNAME and third-party scripts', () => {
    expect(classifyServing('https://www.shop.example.co.uk/a.js', page, {})).toBe('first-party');
    expect(classifyServing('https://static.shop.example.co.uk/a.js', page, {})).toBe(
      'first-party-subdomain',
    );
    expect(
      classifyServing('https://metrics.shop.example.co.uk/a.js', page, {
        'metrics.shop.example.co.uk': ['edge.vendor.test'],
      }),
    ).toBe('cname-cloaked');
    expect(classifyServing('https://cdn.vendor.test/a.js', page, {})).toBe('third-party');
    expect(classifyServing('https://example.co.uk/a.js', page, {})).toBe('first-party-subdomain');
    expect(classifyServing('https://other.co.uk/a.js', page, {})).toBe('third-party');
  });

  describe('inline code, by the documents it ran in (radar-2, radar-r2-5)', () => {
    const own = ['https://shop.example.co.uk/', page];
    const top = (url: string): InlineContext => ({ doc: { id: url, url, top: true } });
    const frame = (url: string, parents?: string[], id = url): InlineContext =>
      parents ? { doc: { id, url, top: false }, parents } : { doc: { id, url, top: false } };
    const widget = 'https://widget.vendor.test/frame.html';

    it("counts the site's own documents and same-site frames as the site's", () => {
      expect(classifyInline([top(page)], own)).toEqual({ serving: 'inline', documentUrl: page });
      expect(classifyInline([frame('https://static.shop.example.co.uk/f.html')], own)).toEqual({
        serving: 'inline',
        documentUrl: 'https://static.shop.example.co.uk/f.html',
      });
      // A srcdoc frame of the page itself.
      expect(classifyInline([frame('about:srcdoc', [page])], own).serving).toBe('inline');
    });

    it('attributes frames of another site, and the documents they contain, to that site', () => {
      expect(classifyInline([frame(widget, [page])], own)).toEqual({
        serving: 'third-party-frame',
        documentUrl: widget,
      });
      for (const url of ['about:srcdoc', 'about:blank', 'data:text/html,<script>x</script>']) {
        expect(classifyInline([frame(url, [widget, page])], own)).toEqual({
          serving: 'third-party-frame',
          documentUrl: widget,
        });
        // Nested twice: the nearest frame with a URL of its own.
        expect(classifyInline([frame(url, ['about:srcdoc', widget, page])], own).documentUrl).toBe(
          widget,
        );
      }
      // A blob: URL names the origin that created it.
      expect(
        classifyInline([frame('blob:https://widget.vendor.test/0b6f-4d1c', [page])], own),
      ).toEqual({ serving: 'third-party-frame', documentUrl: 'https://widget.vendor.test/' });
    });

    it("does not count a document it cannot attribute as the site's own", () => {
      // Runs recorded before the frame parents were: srcdoc and about:blank say nothing.
      expect(classifyInline([frame('about:srcdoc')], own)).toEqual({ serving: 'unknown-document' });
      expect(classifyInline([frame('about:blank', [])], own).serving).toBe('unknown-document');
      expect(classifyInline([frame('data:text/html,x', ['data:text/html,y'])], own).serving).toBe(
        'unknown-document',
      );
      expect(classifyInline([top('about:blank')], own).serving).toBe('unknown-document');
      expect(classifyInline([], own).serving).toBe('unknown-document');
    });

    it("keeps the target's own top-level page the site's after it navigated to another site", () => {
      // https://brand.example/ ran the code, then navigated to https://www.brand-shop.example/.
      const navigated = ['https://brand.example/', 'https://www.brand-shop.example/'];
      expect(classifyInline([top('https://brand.example/')], navigated)).toEqual({
        serving: 'inline',
        documentUrl: 'https://brand.example/',
      });
      // A popup, or a page of a third site the visit passed through, is not the site's.
      expect(classifyInline([top('https://ads.vendor.test/landing')], navigated)).toEqual({
        serving: 'third-party-page',
        documentUrl: 'https://ads.vendor.test/landing',
      });
    });

    it('claims the least when one inline URL ran in several documents', () => {
      const ownSrcdoc = frame('about:srcdoc', [page], 'a');
      const widgetSrcdoc = frame('about:srcdoc', [widget, page], 'b');
      const unknownSrcdoc = frame('about:srcdoc', undefined, 'c');
      expect(classifyInline([ownSrcdoc, widgetSrcdoc], own).serving).toBe('third-party-frame');
      expect(classifyInline([widgetSrcdoc, ownSrcdoc], own).serving).toBe('third-party-frame');
      expect(classifyInline([ownSrcdoc, unknownSrcdoc], own).serving).toBe('unknown-document');
    });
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

  it("exempts a local target's own origin and nothing else", () => {
    const policy = { allowHosts: [], allowOrigins: ['http://127.0.0.1:8080'] };
    expect(blockedTarget('http://127.0.0.1:8080/page', policy)).toBeUndefined();
    expect(blockedTarget('ws://127.0.0.1:8080/socket', policy)).toBeUndefined();
    expect(blockedTarget('http://127.0.0.1:8081/', policy)).toBe('loopback');
    expect(blockedTarget('http://localhost:8080/', policy)).toBe('loopback');
  });
});
