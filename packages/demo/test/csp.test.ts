import { describe, expect, it } from 'vitest';
import { readConfig } from '../src/config.js';
import { contentSecurityPolicy } from '../src/csp.js';

// The demo's content security policy (docs/specs/demo-api.md, "The demo's CSP") must let the
// deployment's own probes through and nothing else. The probe URL formats are W4's
// (docs/specs/dedup.md, "Probe parameters"): the resolver probe on a per-page host below
// `r.<zone>`, and the CSS probes below the capture server's `/cp/` path.

const PAGE = 'https://demo.example/';
const NONCE = 'n_3b7e19c25d4f8a60';
const RESOLVER_PROBE = 'https://n-3b7e19c25d4f8a60.r.probe.example.net/r.gif';
const RESOLVER_PROBE_BUSTED = 'https://k3p9x2qa.n-3b7e19c25d4f8a60.r.probe.example.net/r.gif';

const policyOf = (env: Parameters<typeof readConfig>[0]) => contentSecurityPolicy(readConfig(env));

function sourcesOf(policy: string, directive: string): string[] {
  const found = policy.split('; ').find((part) => part.startsWith(`${directive} `));
  return found ? found.split(' ').slice(1) : [];
}

/**
 * Whether a directive of the policy lets a URL load: CSP source matching (CSP Level 3, "Does url
 * match expression in origin") for the source forms this policy uses.
 */
function allows(policy: string, directive: string, url: string, page = PAGE): boolean {
  const target = new URL(url);
  const self = new URL(page);
  const defaultPort = (protocol: string) => (protocol === 'https:' ? '443' : '80');
  return sourcesOf(policy, directive).some((source) => {
    if (source === "'self'") return target.origin === self.origin;
    if (source === "'none'") return false;
    if (/^[a-z]+:$/.test(source)) return target.protocol === source;
    const match = /^(?:(https?):\/\/)?(\*\.)?([^/:*]+)(?::(\d+))?(\/.*)?$/.exec(source);
    if (!match) return false;
    const [, scheme, wildcard, host = '', port, path] = match;
    // A source without a scheme takes the page's, and HTTP sources also match HTTPS.
    const from = scheme ? `${scheme}:` : self.protocol;
    const schemeOk = target.protocol === from || (from === 'http:' && target.protocol === 'https:');
    const hostOk = wildcard ? target.hostname.endsWith(`.${host}`) : target.hostname === host;
    const portOk =
      (port ?? defaultPort(target.protocol)) === (target.port || defaultPort(target.protocol));
    const pathOk =
      !path || (path.endsWith('/') ? target.pathname.startsWith(path) : target.pathname === path);
    return schemeOk && hostOk && portOk && pathOk;
  });
}

describe('content security policy', () => {
  it('allows only the page itself without an API or a probe zone', () => {
    expect(policyOf({})).toBe(
      [
        "default-src 'self'",
        "script-src 'self'",
        "style-src 'self'",
        "img-src 'self' data: blob:",
        "font-src 'self'",
        "connect-src 'self'",
        "object-src 'none'",
        "base-uri 'self'",
        "form-action 'self'",
      ].join('; '),
    );
    expect(policyOf({ NUNCHI_DEMO_API_BASE: '/api' })).toBe(policyOf({}));
  });

  it('never allows inline or evaluated code, or scripts from another origin', () => {
    const policy = policyOf({
      NUNCHI_DEMO_API_BASE: 'https://collect.example/api',
      NUNCHI_DEMO_PROBE_ZONE: 'probe.example.net',
    });
    expect(policy).not.toMatch(/unsafe-inline|unsafe-eval/);
    expect(sourcesOf(policy, 'script-src')).toEqual(["'self'"]);
    expect(sourcesOf(policy, 'default-src')).toEqual(["'self'"]);
    expect(allows(policy, 'script-src', 'https://collect.example/api/cp/x.js')).toBe(false);
    expect(allows(policy, 'script-src', RESOLVER_PROBE)).toBe(false);
  });

  it('lets the resolver probe load as an image or a no-cors fetch, on its per-page host', () => {
    const policy = policyOf({ NUNCHI_DEMO_PROBE_ZONE: 'probe.example.net' });
    // Plans use one label; the probe servers also accept more, which the wildcard covers as well.
    for (const url of [RESOLVER_PROBE, RESOLVER_PROBE_BUSTED]) {
      expect(allows(policy, 'img-src', url)).toBe(true);
      expect(allows(policy, 'connect-src', url)).toBe(true);
    }
    // The wildcard appears only for the probe hosts, in these two directives.
    const wildcards = policy.split('; ').filter((part) => part.includes('*'));
    expect(wildcards.map((part) => part.split(' ')[0])).toEqual(['img-src', 'connect-src']);
    for (const part of wildcards) {
      expect(part.split(' ').filter((source) => source.includes('*'))).toEqual([
        'https://*.r.probe.example.net',
      ]);
    }
  });

  it('blocks the resolver probe without a configured zone (the DNS part stays unavailable)', () => {
    const policy = policyOf({ NUNCHI_DEMO_API_BASE: 'https://collect.example' });
    expect(allows(policy, 'img-src', RESOLVER_PROBE)).toBe(false);
    expect(allows(policy, 'connect-src', RESOLVER_PROBE)).toBe(false);
    expect(policy).not.toContain('*');
  });

  it('keeps hosts outside the probe zone out', () => {
    const policy = policyOf({ NUNCHI_DEMO_PROBE_ZONE: 'probe.example.net' });
    for (const url of [
      'https://evil.example/r.gif',
      'https://probe.example.net/r.gif',
      'https://r.probe.example.net/r.gif',
      'https://x.probe.example.net/r.gif',
      'https://n-1.r.probe.example.net.evil.example/r.gif',
      'https://n-1.r.probe.example.net:8443/r.gif',
      'http://n-1.r.probe.example.net/r.gif',
    ]) {
      expect(allows(policy, 'img-src', url), url).toBe(false);
      expect(allows(policy, 'connect-src', url), url).toBe(false);
    }
  });

  it('allows the probe only over HTTPS, on the configured port, even on a plain-HTTP lab page', () => {
    const policy = policyOf({ NUNCHI_DEMO_PROBE_ZONE: 'probe.localhost:8443' });
    const lab = 'http://localhost:5173/';
    const probe = 'https://n-3b7e19c25d4f8a60.r.probe.localhost:8443/r.gif';
    expect(allows(policy, 'img-src', probe, lab)).toBe(true);
    expect(allows(policy, 'img-src', probe.replace(':8443', ':9443'), lab)).toBe(false);
    // The SDK never asks for a plain-HTTP probe, so the policy does not allow one either.
    expect(allows(policy, 'img-src', probe.replace('https:', 'http:'), lab)).toBe(false);
  });

  it('allows the probe on the configured port alone, also where that is not 443', () => {
    const policy = policyOf({ NUNCHI_DEMO_PROBE_ZONE: 'probe.example.net:8443' });
    const at = (port: string) => RESOLVER_PROBE.replace('example.net/', `example.net${port}/`);
    for (const directive of ['img-src', 'connect-src']) {
      expect(sourcesOf(policy, directive)).toContain('https://*.r.probe.example.net:8443');
      expect(allows(policy, directive, at(':8443'))).toBe(true);
      for (const port of ['', ':443', ':8444', ':80'])
        expect(allows(policy, directive, at(port)), port).toBe(false);
    }
    // Without a port the zone's hosts are allowed on 443, the one that a source without one means.
    const standard = policyOf({ NUNCHI_DEMO_PROBE_ZONE: 'probe.example.net' });
    expect(allows(standard, 'img-src', at(''))).toBe(true);
    expect(allows(standard, 'img-src', at(':8443'))).toBe(false);
  });

  it("lets the CSS probes load from another API origin, below the server's /cp/ path only", () => {
    const policy = policyOf({ NUNCHI_DEMO_API_BASE: 'https://collect.example' });
    const stylesheet = `https://collect.example/cp/${NONCE}/1/s.css`;
    const load = `https://collect.example/cp/${NONCE}/1/h/42`;
    expect(allows(policy, 'style-src', stylesheet)).toBe(true);
    expect(allows(policy, 'img-src', load)).toBe(true);
    expect(allows(policy, 'font-src', load)).toBe(true);
    expect(allows(policy, 'connect-src', 'https://collect.example/v1/report')).toBe(true);
    for (const directive of ['style-src', 'img-src', 'font-src']) {
      expect(allows(policy, directive, 'https://collect.example/v1/report')).toBe(false);
      expect(allows(policy, directive, 'https://collect.example/other/s.css')).toBe(false);
      expect(allows(policy, directive, `https://evil.example/cp/${NONCE}/1/s.css`)).toBe(false);
    }
  });

  it('puts the CSS probe path below the API base when the base has a path', () => {
    const policy = policyOf({ NUNCHI_DEMO_API_BASE: 'https://collect.example/api/' });
    expect(sourcesOf(policy, 'style-src')).toEqual(["'self'", 'https://collect.example/api/cp/']);
    expect(sourcesOf(policy, 'connect-src')).toEqual(["'self'", 'https://collect.example']);
    expect(allows(policy, 'style-src', `https://collect.example/api/cp/${NONCE}/1/s.css`)).toBe(
      true,
    );
    expect(allows(policy, 'style-src', `https://collect.example/cp/${NONCE}/1/s.css`)).toBe(false);
  });

  it('needs no extra source when the API is under the page origin', () => {
    const policy = policyOf({ NUNCHI_DEMO_API_BASE: '/api' });
    expect(allows(policy, 'style-src', `https://demo.example/api/cp/${NONCE}/1/s.css`)).toBe(true);
    expect(allows(policy, 'font-src', `https://demo.example/api/cp/${NONCE}/1/h/7`)).toBe(true);
  });

  it('cannot be widened or broken out of through the API base', () => {
    const policy = policyOf({ NUNCHI_DEMO_API_BASE: 'https://collect.example/a;b,c"d' });
    expect(policy.split('; ')).toHaveLength(9);
    expect(policy).not.toContain('"');
    expect(sourcesOf(policy, 'style-src')).toEqual([
      "'self'",
      'https://collect.example/a%3Bb%2Cc%22d/cp/',
    ]);
  });
});

describe('API base setting', () => {
  it('keeps the root of the page origin as an API, apart from no API at all', () => {
    expect(readConfig({}).apiBase).toBe('');
    expect(readConfig({ NUNCHI_DEMO_API_BASE: ' / ' }).apiBase).toBe('/');
    expect(readConfig({ NUNCHI_DEMO_API_BASE: '/api/' }).apiBase).toBe('/api');
    // Under the page origin, 'self' covers the API and its probes.
    expect(policyOf({ NUNCHI_DEMO_API_BASE: '/' })).toBe(policyOf({}));
  });

  it('allows the API host of a base without a scheme, in the scheme of the page', () => {
    const policy = policyOf({ NUNCHI_DEMO_API_BASE: '//collect.example/api' });
    expect(sourcesOf(policy, 'connect-src')).toEqual(["'self'", 'collect.example']);
    expect(allows(policy, 'connect-src', 'https://collect.example/api/v1/report')).toBe(true);
    expect(allows(policy, 'style-src', `https://collect.example/api/cp/${NONCE}/1/s.css`)).toBe(
      true,
    );
    // Browsers read `/\host` as `//host` too.
    expect(policyOf({ NUNCHI_DEMO_API_BASE: '/\\collect.example/api' })).toBe(policy);
  });

  it('reads a scheme in capitals as a scheme', () => {
    const policy = policyOf({ NUNCHI_DEMO_API_BASE: 'HTTPS://Collect.Example/api' });
    expect(sourcesOf(policy, 'connect-src')).toEqual(["'self'", 'https://collect.example']);
  });

  it.each(['ftp://collect.example/api', 'javascript:alert(1)', 'data:text/plain,x'])(
    'refuses %s, which the policy cannot name',
    (value) => {
      expect(() => readConfig({ NUNCHI_DEMO_API_BASE: value })).toThrow(/NUNCHI_DEMO_API_BASE/);
    },
  );
});

describe('probe zone setting', () => {
  it('accepts a DNS zone, with an optional port, and normalizes it', () => {
    expect(readConfig({}).probeZone).toBe('');
    expect(readConfig({ NUNCHI_DEMO_PROBE_ZONE: ' Probe.Example.NET. ' }).probeZone).toBe(
      'probe.example.net',
    );
    expect(readConfig({ NUNCHI_DEMO_PROBE_ZONE: 'probe.localhost:8080' }).probeZone).toBe(
      'probe.localhost:8080',
    );
    expect(readConfig({ NUNCHI_DEMO_PROBE_ZONE: 'xn--9t4b11yi5a.example' }).probeZone).toBe(
      'xn--9t4b11yi5a.example',
    );
  });

  it.each([
    '*',
    '*.example.net',
    'example',
    'https://probe.example.net',
    'probe.example.net/path',
    'probe.example.net:0',
    'probe.example.net:70000',
    'probe.example.net:80:80',
    'probe..example.net',
    '-probe.example.net',
    'probe.example.net; script-src *',
    "probe.example.net 'unsafe-inline'",
    '10.0.0.1',
    'probe_zone.example.net',
  ])('refuses %s, which would widen or break the policy', (value) => {
    expect(() => readConfig({ NUNCHI_DEMO_PROBE_ZONE: value })).toThrow(/NUNCHI_DEMO_PROBE_ZONE/);
  });
});
