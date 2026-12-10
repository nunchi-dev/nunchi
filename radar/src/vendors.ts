/**
 * Script vendors. A script is attributed to a vendor by the host or URL pattern it was served
 * from, by a code signature, or because its bytes equal a script already attributed elsewhere in
 * the run (which is how a vendor script served from a site's own origin is recognised).
 *
 * The default rules are the URL patterns published with Luo et al., "Canvassing the Fingerprinters"
 * (IMC 2025, used to attribute canvas fingerprinting scripts) and the AliExpress script directory
 * from docs/research/aliexpress-webaudio-2026.md. A match states that a script matches a published
 * pattern; it is not a claim about what the vendor does with the data. Extend or replace the rules
 * with `--vendors <file.json>` (an array of `VendorRule`).
 */

export interface VendorRule {
  id: string;
  name: string;
  /** Host names (and their subdomains) that serve the vendor's scripts. */
  hosts?: string[];
  /** Substrings of the script URL. */
  urlIncludes?: string[];
  /** Substrings of the script body. */
  codeIncludes?: string[];
  /** Where the rule comes from. */
  source: string;
}

export type MatchedBy = 'host' | 'url-pattern' | 'code-signature' | 'same-bytes';

export interface VendorMatch {
  id: string;
  name: string;
  matchedBy: MatchedBy;
}

const IMC_2025 = 'Luo et al., Canvassing the Fingerprinters, IMC 2025 (vendor URL patterns)';

export const DEFAULT_VENDORS: VendorRule[] = [
  { id: 'akamai', name: 'Akamai', urlIncludes: ['/akam/'], source: IMC_2025 },
  { id: 'fingerprintjs', name: 'FingerprintJS', hosts: ['fpnpmcdn.net'], source: IMC_2025 },
  { id: 'mail-ru', name: 'mail.ru', hosts: ['privacy-cs.mail.ru'], source: IMC_2025 },
  { id: 'aws-waf', name: 'AWS WAF', hosts: ['awswaf.com'], source: IMC_2025 },
  { id: 'insurads', name: 'InsurAds', hosts: ['insurads.com'], source: IMC_2025 },
  { id: 'signifyd', name: 'Signifyd', hosts: ['signifyd.com'], source: IMC_2025 },
  { id: 'perimeterx', name: 'PerimeterX', hosts: ['px-cloud.net'], source: IMC_2025 },
  { id: 'sift', name: 'Sift', hosts: ['sift.com'], source: IMC_2025 },
  { id: 'shopify', name: 'Shopify', urlIncludes: ['shopifycloud'], source: IMC_2025 },
  { id: 'adscore', name: 'Adscore', hosts: ['adsco.re'], source: IMC_2025 },
  { id: 'geetest', name: 'GeeTest', hosts: ['geetest.com'], source: IMC_2025 },
  {
    id: 'alibaba-awsc',
    name: 'Alibaba AWSC',
    urlIncludes: ['/AWSC/'],
    source:
      'docs/research/aliexpress-webaudio-2026.md (collina.js and fireyejs.js are served from the AWSC directory)',
  },
];

export function validateVendorRules(input: unknown): VendorRule[] {
  if (!Array.isArray(input)) throw new Error('vendor rules must be a JSON array');
  return input.map((raw, i) => {
    const rule = raw as Partial<VendorRule>;
    if (
      typeof rule.id !== 'string' ||
      typeof rule.name !== 'string' ||
      typeof rule.source !== 'string'
    ) {
      throw new Error(`vendor rule ${i} needs string id, name and source`);
    }
    const list = (value: unknown, field: string): string[] | undefined => {
      if (value === undefined) return undefined;
      if (!Array.isArray(value) || value.some((v) => typeof v !== 'string' || v === '')) {
        throw new Error(`vendor rule ${rule.id}: ${field} must be an array of non-empty strings`);
      }
      return value as string[];
    };
    const result: VendorRule = { id: rule.id, name: rule.name, source: rule.source };
    const hosts = list(rule.hosts, 'hosts');
    const urlIncludes = list(rule.urlIncludes, 'urlIncludes');
    const codeIncludes = list(rule.codeIncludes, 'codeIncludes');
    if (hosts) result.hosts = hosts.map((h) => h.toLowerCase());
    if (urlIncludes) result.urlIncludes = urlIncludes;
    if (codeIncludes) result.codeIncludes = codeIncludes;
    if (!hosts && !urlIncludes && !codeIncludes) {
      throw new Error(`vendor rule ${rule.id} has no hosts, urlIncludes or codeIncludes`);
    }
    return result;
  });
}

export class VendorMatcher {
  readonly rules: readonly VendorRule[];

  constructor(rules: readonly VendorRule[]) {
    this.rules = rules;
  }

  byLocation(url: string): VendorMatch | undefined {
    let host: string;
    try {
      host = new URL(url).hostname.toLowerCase();
    } catch {
      return undefined;
    }
    for (const rule of this.rules) {
      if (rule.hosts?.some((h) => host === h || host.endsWith(`.${h}`))) {
        return { id: rule.id, name: rule.name, matchedBy: 'host' };
      }
    }
    for (const rule of this.rules) {
      if (rule.urlIncludes?.some((part) => url.includes(part))) {
        return { id: rule.id, name: rule.name, matchedBy: 'url-pattern' };
      }
    }
    return undefined;
  }

  byCode(code: string): VendorMatch | undefined {
    for (const rule of this.rules) {
      if (rule.codeIncludes?.some((part) => code.includes(part))) {
        return { id: rule.id, name: rule.name, matchedBy: 'code-signature' };
      }
    }
    return undefined;
  }

  /** Hosts that serve the vendor's own copy of its scripts, used to test block lists. */
  vendorHosts(id: string): string[] {
    return this.rules.find((rule) => rule.id === id)?.hosts ?? [];
  }
}
