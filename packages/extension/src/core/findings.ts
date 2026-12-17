/**
 * Findings: what the detectors conclude from a page's observer events. A finding states which
 * technique was observed, the facts that triggered it and the script evidence. Wording elsewhere
 * (UI, reports) describes observed behaviour only; it never asserts intent or legality.
 */

export const TECHNIQUES = [
  'audio',
  'canvas',
  'webgl',
  'fonts',
  'webrtc',
  'local-network',
  'server-side',
] as const;

export type Technique = (typeof TECHNIQUES)[number];

export type Severity = 'high' | 'medium' | 'low';
export type Confidence = 'high' | 'medium' | 'low';

export type FactValue = string | number | boolean | string[];
export type Facts = Record<string, FactValue>;

export interface FindingMeta {
  technique: Technique;
  severity: Severity;
  /** Related entries in registry/signals.yaml. */
  relatedSignals: string[];
}

/**
 * Every finding the detectors can produce. Severity reflects the effect on the visitor: `high`
 * for side effects or reaching into the local network, `medium` for fingerprinting reads, `low`
 * for follow-up behaviour.
 */
export const FINDINGS = {
  'audio.hidden-context': {
    technique: 'audio',
    severity: 'high',
    relatedSignals: ['audio.live.fft', 'audio.live.props'],
  },
  'audio.oscillator-readback': {
    technique: 'audio',
    severity: 'medium',
    relatedSignals: ['audio.live.fft'],
  },
  'audio.offline-render': {
    technique: 'audio',
    severity: 'medium',
    relatedSignals: ['audio.offline.compressor', 'audio.offline.variants'],
  },
  'canvas.readback': {
    technique: 'canvas',
    severity: 'medium',
    relatedSignals: ['render.canvas2d'],
  },
  'webgl.parameters': {
    technique: 'webgl',
    severity: 'medium',
    relatedSignals: ['render.webgl-params', 'render.webgpu'],
  },
  'webgl.readback': {
    technique: 'webgl',
    severity: 'medium',
    relatedSignals: ['render.webgl-image'],
  },
  'fonts.probing': { technique: 'fonts', severity: 'medium', relatedSignals: ['render.fonts'] },
  'webrtc.ice-probe': {
    technique: 'webrtc',
    severity: 'medium',
    relatedSignals: ['media.ice', 'media.sdp'],
  },
  'local-network.request': {
    technique: 'local-network',
    severity: 'high',
    relatedSignals: [],
  },
  'server-side.upload': { technique: 'server-side', severity: 'low', relatedSignals: [] },
} as const satisfies Record<string, FindingMeta>;

export type FindingId = keyof typeof FINDINGS;

export const FINDING_IDS = Object.keys(FINDINGS) as FindingId[];

export interface ScriptEvidence {
  url: string;
  line?: number;
  col?: number;
  /**
   * The code is inline in the document it ran in (or created from it by eval). That document can
   * be a cross-site frame: compare `url`, which is then the frame's URL, with the page URL.
   */
  inline: boolean;
  /**
   * For code in a document without a URL of its own (`about:blank`, `about:srcdoc`), the origin of
   * the document that reported it, when known: whose code it is (see `DocRef.origin`).
   */
  origin?: string;
  /** That document is sandboxed, so `origin` is the origin of the frame that wrote it. */
  sandboxed?: true;
  /** Evidence events attributed to this script. */
  calls: number;
}

export interface Finding {
  id: FindingId;
  technique: Technique;
  severity: Severity;
  confidence: Confidence;
  facts: Facts;
  /** Scripts the evidence events were attributed to, in order of first appearance. */
  scripts: ScriptEvidence[];
  /** Indices of the evidence events in the analyzed event list (ascending, capped for display). */
  evidence: number[];
  /** Number of evidence events before capping. */
  count: number;
  /** `t` of the first evidence event, in milliseconds since its document's time origin. */
  firstSeen: number;
  relatedSignals: string[];
}

/** A finding as the detectors return it, with everything it rests on. */
export interface CompleteFinding extends Finding {
  /** Indices of all its evidence events, ascending: `evidence` without the cap. */
  events: number[];
  /**
   * Indices of all the events it rests on: its evidence events, and those of the findings it
   * follows from (an upload is one only after fingerprinting calls of the same script). The
   * detectors give the same finding for these events alone.
   */
  basis: number[];
}

export function techniqueOf(id: FindingId): Technique {
  return FINDINGS[id].technique;
}

export function severityRank(severity: Severity): number {
  return severity === 'high' ? 3 : severity === 'medium' ? 2 : 1;
}

/** Techniques with at least one finding of medium or high confidence, in canonical order. */
export function observedTechniques(findings: readonly Finding[]): Technique[] {
  const seen = new Set(findings.filter((f) => f.confidence !== 'low').map((f) => f.technique));
  return TECHNIQUES.filter((t) => seen.has(t));
}
