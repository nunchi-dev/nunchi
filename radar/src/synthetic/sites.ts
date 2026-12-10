/**
 * The synthetic web: `site-001.example` … `site-NNN.example`, each built from a deterministic
 * pattern so every site has a known ground truth (techniques, vendors, how vendor code is served
 * and whether that copy is on the self-test block list).
 */

import { TECHNIQUES, type Technique } from '@nunchi/extension/core';
import type { Serving } from '../serving.ts';
import { INLINE_BENIGN, INLINE_FINGERPRINT, SCRIPTS, type ScriptName } from './scripts.ts';

export interface ScriptPlacement {
  script: ScriptName;
  /** Where the page loads it from. */
  url: (site: SyntheticSite, port: number) => string;
  serving: Serving;
}

export interface ExpectedVendor {
  id: string;
  serving: Serving;
  avoidsListByFirstParty: boolean | null;
}

export interface SyntheticSite {
  rank: number;
  domain: string;
  status: number;
  scripts: ScriptPlacement[];
  inline: string[];
  expected: { techniques: Technique[]; vendors: ExpectedVendor[] };
}

const vendorHost: Record<ScriptName, string> = {
  alpha: 'cdn.alpha-fp.test',
  bravo: 'static.bravo-shield.test',
  charlie: 'cdn.charlie-metrics.test',
  delta: 'cdn.delta-sync.test',
  echo: 'cdn.echo-analytics.test',
};
const vendorPath: Record<ScriptName, string> = {
  alpha: '/v3/fp.js',
  bravo: '/bd/sensor.js',
  charlie: '/c.js',
  delta: '/sync.js',
  echo: '/e.js',
};

export const CNAME_HOST_PREFIX = 'metrics.';
export const CNAME_TARGET = 'edge.alpha-fp.test';

const thirdParty = (script: ScriptName): ScriptPlacement => ({
  script,
  url: (_site, port) => `http://${vendorHost[script]}:${port}${vendorPath[script]}`,
  serving: 'third-party',
});
const sameHost = (script: ScriptName, path: string): ScriptPlacement => ({
  script,
  url: (site, port) => `http://${site.domain}:${port}${path}`,
  serving: 'first-party',
});
const cnameSubdomain = (script: ScriptName): ScriptPlacement => ({
  script,
  url: (site, port) => `http://${CNAME_HOST_PREFIX}${site.domain}:${port}/fp.js`,
  serving: 'cname-cloaked',
});

/** Pattern by rank modulo 10. */
function placementsFor(rank: number): { scripts: ScriptPlacement[]; inline: string[] } {
  switch (rank % 10) {
    case 1:
      return { scripts: [thirdParty('alpha')], inline: [] };
    case 2:
      return { scripts: [sameHost('alpha', '/assets/fp.js')], inline: [] };
    case 3:
      return { scripts: [cnameSubdomain('alpha')], inline: [] };
    case 4:
      return { scripts: [thirdParty('bravo')], inline: [] };
    case 5:
      return { scripts: [thirdParty('charlie')], inline: [] };
    case 6:
      return { scripts: [thirdParty('delta')], inline: [] };
    case 7:
      return { scripts: [], inline: [INLINE_FINGERPRINT] };
    case 8:
      return { scripts: [thirdParty('echo')], inline: [INLINE_BENIGN] };
    case 9:
      return { scripts: [thirdParty('alpha'), sameHost('bravo', '/js/bd.js')], inline: [] };
    default:
      return { scripts: rank % 20 === 0 ? [thirdParty('echo')] : [], inline: [] };
  }
}

/**
 * Whether a first-party copy's URL is not on the self-test list while the vendor's own host is
 * (see BLOCKLIST): alpha and bravo hosts are listed; third-party copies never count.
 */
function avoids(script: ScriptName, serving: Serving): boolean | null {
  if (serving === 'third-party') return false;
  return script === 'alpha' || script === 'bravo' || script === 'charlie' ? true : null;
}

export function syntheticSites(count: number): SyntheticSite[] {
  const sites: SyntheticSite[] = [];
  for (let rank = 1; rank <= count; rank++) {
    const domain = `site-${String(rank).padStart(3, '0')}.example`;
    const { scripts, inline } = placementsFor(rank);
    const techniques = new Set<Technique>();
    const vendors: ExpectedVendor[] = [];
    for (const placement of scripts) {
      const script = SCRIPTS[placement.script];
      for (const technique of script.techniques) techniques.add(technique);
      // Vendors are reported for scripts with fingerprinting findings other than local network.
      if (script.techniques.some((t) => t !== 'local-network')) {
        vendors.push({
          id: script.vendor,
          serving: placement.serving,
          avoidsListByFirstParty: avoids(placement.script, placement.serving),
        });
      }
    }
    if (inline.includes(INLINE_FINGERPRINT)) {
      techniques.add('audio');
      techniques.add('canvas');
    }
    sites.push({
      rank,
      domain,
      status: rank === 50 ? 500 : 200,
      scripts,
      inline,
      expected: {
        techniques: TECHNIQUES.filter((t) => techniques.has(t)),
        vendors: vendors.sort((a, b) => (a.id < b.id ? -1 : 1)),
      },
    });
  }
  return sites;
}

export function vendorScriptPath(script: ScriptName): { host: string; path: string } {
  return { host: vendorHost[script], path: vendorPath[script] };
}

export function pageHtml(site: SyntheticSite, port: number): string {
  const external = site.scripts.map((s) => `<script src="${s.url(site, port)}"></script>`);
  const inline = site.inline.map((code) => `<script>${code}</script>`);
  return [
    '<!doctype html>',
    `<html lang="en"><head><meta charset="utf-8"><title>${site.domain}</title></head>`,
    `<body><h1>${site.domain}</h1><p>Synthetic site for the Radar self-test.</p>`,
    ...external,
    ...inline,
    '</body></html>',
  ].join('\n');
}
