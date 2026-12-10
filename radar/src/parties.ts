/**
 * Who a finding is about (review finding radar-2). The detectors run on a page's events together
 * and decide whether the page is fingerprinted; they pool the calls of every script, so a harmless
 * call beside a widget that really fingerprints is part of the same finding. A party (the site, a
 * vendor, a script URL) is named for a finding only when the detectors give the same one for that
 * party's events among those the finding rests on. An event outside them never counts: a call's
 * peer connection that another script's media cleared is no probe, whoever is looked at alone
 * (radar-r7-3).
 *
 * A party is a set of units: the calls of one script URL from documents placed alike.
 */

import {
  analyze,
  type CompleteFinding,
  type Finding,
  type PageEvent,
} from '@nunchi/extension/core';

/** Whether a finding counts as fingerprinting: not of low confidence, nor a local request. */
export function isFingerprinting(finding: Pick<Finding, 'confidence' | 'technique'>): boolean {
  return finding.confidence !== 'low' && finding.technique !== 'local-network';
}

/** The events a finding rests on, by who made them. */
interface Split {
  byUnit: Map<string, number[]>;
  /** Those without a script, by the object they are about. */
  byObject: Map<string, number[]>;
}

export class Parties {
  readonly #events: readonly PageEvent[];
  readonly #pageUrl: string;
  readonly #unitOf: (event: PageEvent, url: string) => string;
  /** Of each audio context or peer connection, the units that called it. */
  readonly #users = new Map<string, Set<string>>();
  /** The audio contexts and peer connections each unit called. */
  readonly #objects = new Map<string, Set<string>>();
  readonly #splits = new Map<CompleteFinding, Split>();

  /** `unitOf` gives the unit of an event with a script. */
  constructor(
    events: readonly PageEvent[],
    pageUrl: string,
    unitOf: (event: PageEvent, url: string) => string,
  ) {
    this.#events = events;
    this.#pageUrl = pageUrl;
    this.#unitOf = unitOf;
    for (const event of events) {
      const unit = this.#unit(event);
      const object = objectOf(event);
      if (unit === undefined || object === undefined) continue;
      add(this.#users, object, unit);
      add(this.#objects, unit, object);
    }
  }

  /**
   * The finding these units' own events give, if they meet the bar the page's finding meets: any
   * confidence for one of low confidence, else more than that.
   */
  named(units: ReadonlySet<string>, finding: CompleteFinding): Finding | undefined {
    const split = this.#split(finding);
    const places: number[] = [];
    const objects = new Set<string>();
    for (const unit of units) {
      places.push(...(split.byUnit.get(unit) ?? []));
      for (const object of this.#objects.get(unit) ?? []) objects.add(object);
    }
    if (places.length === 0) return undefined;
    // Events without a script (what the observer says later of an audio context) are a party's
    // when it alone used the object they are about.
    for (const object of objects) {
      const loose = split.byObject.get(object);
      if (loose && [...(this.#users.get(object) ?? [])].every((unit) => units.has(unit))) {
        places.push(...loose);
      }
    }
    places.sort((a, b) => a - b);
    const found = analyze({
      pageUrl: this.#pageUrl,
      events: places.map((index) => this.#events[index] as PageEvent),
    });
    return found.find(
      (f) => f.id === finding.id && (finding.confidence === 'low' || f.confidence !== 'low'),
    );
  }

  /** Whether these units are named for one of the findings. */
  namedForAny(units: ReadonlySet<string>, findings: readonly CompleteFinding[]): boolean {
    return findings.some((finding) => this.named(units, finding) !== undefined);
  }

  #split(finding: CompleteFinding): Split {
    const known = this.#splits.get(finding);
    if (known) return known;
    const split: Split = { byUnit: new Map(), byObject: new Map() };
    for (const index of finding.basis) {
      const event = this.#events[index];
      if (!event) continue;
      const unit = this.#unit(event);
      const key = unit ?? objectOf(event);
      if (key === undefined) continue;
      const places = unit === undefined ? split.byObject : split.byUnit;
      const list = places.get(key);
      if (list) list.push(index);
      else places.set(key, [index]);
    }
    this.#splits.set(finding, split);
    return split;
  }

  #unit(event: PageEvent): string | undefined {
    const url: unknown = event.script?.url;
    return typeof url === 'string' ? this.#unitOf(event, url) : undefined;
  }
}

/** The audio context or peer connection an event is about, within its document. */
function objectOf(event: PageEvent): string | undefined {
  const data = event.data as { ctx?: unknown; pc?: unknown };
  if (typeof data.ctx === 'number') return `${event.doc.id} ctx ${data.ctx}`;
  if (typeof data.pc === 'number') return `${event.doc.id} pc ${data.pc}`;
  return undefined;
}

function add(sets: Map<string, Set<string>>, key: string, value: string): void {
  const set = sets.get(key);
  if (set) set.add(value);
  else sets.set(key, new Set([value]));
}
