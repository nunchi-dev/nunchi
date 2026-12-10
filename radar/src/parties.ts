/**
 * Who fingerprints, read from each party's own calls (review finding radar-2, sixth round). The
 * detectors run on a page's events together and decide whether the page is fingerprinted; they
 * pool the calls of every script, so a harmless call beside a widget that really fingerprints is
 * part of the same finding. A party (the site, a vendor, a script URL) is named for a finding
 * only when the detectors find it in that party's calls alone.
 *
 * A party is a set of units: the calls of one script URL from documents placed alike.
 */

import { analyze, type Finding, type FindingId, type PageEvent } from '@nunchi/extension/core';

/** Whether a finding counts as fingerprinting: not of low confidence, nor a local request. */
export function isFingerprinting(finding: Pick<Finding, 'confidence' | 'technique'>): boolean {
  return finding.confidence !== 'low' && finding.technique !== 'local-network';
}

export class Parties {
  readonly #events: readonly PageEvent[];
  readonly #pageUrl: string;
  /** The places of each unit's events. */
  readonly #units = new Map<string, number[]>();
  /** Of each audio context or peer connection, the units that called it and its other events. */
  readonly #shared = new Map<string, { units: Set<string>; others: number[] }>();
  readonly #ofUnit = new Map<string, Finding[]>();

  /** `unitOf` gives the unit of an event with a script. */
  constructor(
    events: readonly PageEvent[],
    pageUrl: string,
    unitOf: (event: PageEvent, url: string) => string,
  ) {
    this.#events = events;
    this.#pageUrl = pageUrl;
    events.forEach((event, index) => {
      const url = event.script?.url;
      const unit = typeof url === 'string' ? unitOf(event, url) : undefined;
      if (unit !== undefined) {
        const own = this.#units.get(unit);
        if (own) own.push(index);
        else this.#units.set(unit, [index]);
      }
      const key = objectOf(event);
      if (key === undefined) return;
      const shared = this.#shared.get(key) ?? { units: new Set(), others: [] };
      this.#shared.set(key, shared);
      if (unit !== undefined) shared.units.add(unit);
      else shared.others.push(index);
    });
  }

  units(): string[] {
    return [...this.#units.keys()];
  }

  /** What the detectors find in the calls of these units alone. */
  findings(units: ReadonlySet<string>): Finding[] {
    const places: number[] = [];
    for (const unit of units) places.push(...(this.#units.get(unit) ?? []));
    // Events without a script (a timed snapshot of an audio graph) are a party's when it alone
    // used the object they are about.
    for (const shared of this.#shared.values()) {
      if (shared.others.length === 0 || shared.units.size === 0) continue;
      if ([...shared.units].every((unit) => units.has(unit))) places.push(...shared.others);
    }
    places.sort((a, b) => a - b);
    return analyze({
      pageUrl: this.#pageUrl,
      events: places.map((index) => this.#events[index] as PageEvent),
    });
  }

  /** What one unit's calls alone give for this finding, if it meets the bar the finding meets. */
  own(unit: string, finding: Finding): Finding | undefined {
    let found = this.#ofUnit.get(unit);
    if (!found) {
      found = this.findings(new Set([unit]));
      this.#ofUnit.set(unit, found);
    }
    return found.find(
      (f) => f.id === finding.id && (finding.confidence === 'low' || f.confidence !== 'low'),
    );
  }

  /** Whether the calls of these units alone are fingerprinting, by a finding the page has. */
  fingerprint(units: ReadonlySet<string>, page: ReadonlySet<FindingId>): boolean {
    return (
      units.size > 0 && this.findings(units).some((f) => isFingerprinting(f) && page.has(f.id))
    );
  }
}

/** The audio context or peer connection an event is about, within its document. */
function objectOf(event: PageEvent): string | undefined {
  const data = event.data as { ctx?: unknown; pc?: unknown };
  if (typeof data.ctx === 'number') return `${event.doc.id} ctx ${data.ctx}`;
  if (typeof data.pc === 'number') return `${event.doc.id} pc ${data.pc}`;
  return undefined;
}
