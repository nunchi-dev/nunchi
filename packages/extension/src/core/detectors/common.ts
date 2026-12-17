import type { EventKind, PageEvent } from '../events.ts';
import {
  type CompleteFinding,
  type Confidence,
  type Facts,
  type FactValue,
  FINDINGS,
  type FindingId,
  type ScriptEvidence,
} from '../findings.ts';
import { inheritsOrigin } from '../site.ts';
import { withoutFragment } from '../util.ts';

/** Evidence indices kept per finding, for display. `count` keeps the full number. */
export const MAX_EVIDENCE = 25;

export interface AnalyzeOptions {
  /** Distinct font families that make font probing a finding (doubled for high confidence). */
  fontFamilyThreshold: number;
  /** Canvases or read regions smaller than this in either dimension are ignored. */
  minCanvasSize: number;
  /** Request bodies at least this large count as an upload. */
  uploadMinBytes: number;
  /** Query strings at least this long count as an upload. */
  uploadMinQueryLength: number;
}

export const DEFAULT_OPTIONS: AnalyzeOptions = {
  fontFamilyThreshold: 20,
  minCanvasSize: 16,
  uploadMinBytes: 64,
  uploadMinQueryLength: 256,
};

export interface Indexed {
  index: number;
  event: PageEvent;
}

export interface DetectContext {
  pageUrl: string;
  options: AnalyzeOptions;
  events: readonly PageEvent[];
  byKind: ReadonlyMap<EventKind, readonly Indexed[]>;
}

export function eventsOf(ctx: DetectContext, ...kinds: EventKind[]): Indexed[] {
  const out: Indexed[] = [];
  for (const kind of kinds) out.push(...(ctx.byKind.get(kind) ?? []));
  return out.sort((a, b) => a.index - b.index);
}

export function makeFinding(
  id: FindingId,
  confidence: Confidence,
  facts: Facts,
  evidence: readonly Indexed[],
  /** Events of the findings this one follows from. */
  follows: readonly number[] = [],
): CompleteFinding {
  const sorted = [...new Map(evidence.map((e) => [e.index, e])).values()].sort(
    (a, b) => a.index - b.index,
  );
  const meta = FINDINGS[id];
  const events = sorted.map((e) => e.index);
  return {
    id,
    technique: meta.technique,
    severity: meta.severity,
    confidence,
    facts,
    scripts: collectScripts(sorted),
    evidence: events.slice(0, MAX_EVIDENCE),
    events,
    basis: [...new Set([...events, ...follows])].sort((a, b) => a - b),
    count: sorted.length,
    firstSeen: sorted.reduce((min, e) => Math.min(min, e.event.t), Number.POSITIVE_INFINITY),
    relatedSignals: [...meta.relatedSignals],
  };
}

export function collectScripts(evidence: readonly Indexed[]): ScriptEvidence[] {
  const byUrl = new Map<string, ScriptEvidence>();
  for (const { event } of evidence) {
    const script = event.script;
    if (!script || typeof script.url !== 'string') continue;
    // Two `about:blank` documents of different origins are different code.
    const origin = inheritsOrigin(script.url) ? event.doc.origin : undefined;
    const sandboxed = origin !== undefined && event.doc.sandboxed === true;
    const key =
      origin === undefined ? script.url : `${script.url} ${origin}${sandboxed ? ' sandboxed' : ''}`;
    const existing = byUrl.get(key);
    if (existing) {
      existing.calls += 1;
      continue;
    }
    const entry: ScriptEvidence = {
      url: script.url,
      inline: withoutFragment(script.url) === withoutFragment(event.doc.url),
      calls: 1,
    };
    if (origin !== undefined) entry.origin = origin;
    if (sandboxed) entry.sandboxed = true;
    if (typeof script.line === 'number') entry.line = script.line;
    if (typeof script.col === 'number') entry.col = script.col;
    byUrl.set(key, entry);
  }
  return [...byUrl.values()];
}

/** Facts without the entries whose value is unknown. */
export function compactFacts(input: Record<string, FactValue | undefined>): Facts {
  const facts: Facts = {};
  for (const [key, value] of Object.entries(input)) {
    if (value !== undefined) facts[key] = value;
  }
  return facts;
}

/** Key that scopes per-document ids (audio contexts, canvases, peer connections). */
export function docScoped(event: PageEvent, id: unknown): string | undefined {
  return typeof id === 'number' ? `${event.doc.id}:${id}` : undefined;
}
