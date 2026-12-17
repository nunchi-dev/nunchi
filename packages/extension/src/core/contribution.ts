/**
 * Opt-in anonymous contribution to Radar: interface only.
 *
 * Nothing in this version sends data anywhere. The extension ships `disabledSink`, the settings
 * default to off and the options page shows the switch as unavailable. This module fixes what a
 * future contribution may contain, so it can be reviewed before any transport exists:
 *
 * - the page's registrable domain (eTLD+1) and the day, never full URLs, paths or query strings;
 *   the domain by the ICANN section of the Public Suffix List alone (`coarseSiteOf`), unlike
 *   everywhere else (`siteOf`): a name under a private suffix, such as `jane-doe.github.io`, can
 *   identify a person. Keep the two apart (docs/proposals/W8-contract.md);
 * - finding ids, techniques, confidence and coarse facts (counts, flags, API and node names);
 * - the registrable domains of the scripts involved, never script paths, lines or stacks;
 * - no local-network targets, endpoints, STUN hosts or font names.
 */

import {
  type Confidence,
  type Facts,
  type Finding,
  type FindingId,
  observedTechniques,
  type Technique,
} from './findings.ts';
import { coarseSiteOf, inheritsOrigin, isTupleOrigin, ownScript } from './site.ts';
import { uniqueSorted } from './util.ts';
import { DETECTOR_VERSION } from './version.ts';

export interface AnonymousFinding {
  id: FindingId;
  confidence: Confidence;
  /** Registrable domains of the scripts, or `inline` for code inside the page itself. */
  scriptSites: string[];
  facts: Facts;
}

export interface AnonymousContribution {
  v: 1;
  detectorVersion: string;
  /** Registrable domain (eTLD+1) of the page. */
  site: string;
  /** UTC day of the observation, `YYYY-MM-DD`. */
  date: string;
  techniques: Technique[];
  findings: AnonymousFinding[];
}

export interface ContributionSink {
  /** False for every sink in this version. */
  readonly enabled: boolean;
  submit(contribution: AnonymousContribution): Promise<void>;
}

/** The only sink in this version: contributions are dropped and never leave the device. */
export const disabledSink: ContributionSink = {
  enabled: false,
  async submit() {},
};

/** String-list facts that describe API usage rather than destinations or content. */
const SAFE_LIST_FACTS = new Set([
  'chain',
  'readback',
  'methods',
  'params',
  'via',
  'apis',
  'classes',
]);

export function toAnonymousContribution(
  page: { url: string; findings: readonly Finding[] },
  observedAt: Date,
): AnonymousContribution | undefined {
  // Not `siteOf`: see the top of this file.
  const site = /^https?:/.test(page.url) ? coarseSiteOf(page.url) : undefined;
  if (!site) return undefined;
  return {
    v: 1,
    detectorVersion: DETECTOR_VERSION,
    site,
    date: observedAt.toISOString().slice(0, 10),
    techniques: observedTechniques(page.findings),
    findings: page.findings.map((finding) => ({
      id: finding.id,
      confidence: finding.confidence,
      scriptSites: uniqueSorted(
        finding.scripts.map((s) =>
          (s.inline || inheritsOrigin(s.url)) && ownScript(s.url, page.url, s.origin)
            ? 'inline'
            : /^(?:https?|blob):/.test(s.url)
              ? (coarseSiteOf(s.url) ?? 'unknown')
              : // Code in a blank document a third-party frame made is that frame's site's.
                s.origin !== undefined && isTupleOrigin(s.origin) && /^https?:/.test(s.origin)
                ? (coarseSiteOf(s.origin) ?? 'unknown')
                : 'unknown',
        ),
      ),
      facts: safeFacts(finding.facts),
    })),
  };
}

function safeFacts(facts: Facts): Facts {
  const result: Facts = {};
  for (const [key, value] of Object.entries(facts)) {
    if (typeof value === 'number' || typeof value === 'boolean') result[key] = value;
    else if (Array.isArray(value) && SAFE_LIST_FACTS.has(key)) result[key] = [...value];
  }
  return result;
}
