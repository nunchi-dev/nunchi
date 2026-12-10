import { detectAudio } from './detectors/audio.ts';
import { detectCanvasReadback } from './detectors/canvas.ts';
import {
  type AnalyzeOptions,
  DEFAULT_OPTIONS,
  type DetectContext,
  type Indexed,
} from './detectors/common.ts';
import { detectFontProbing } from './detectors/fonts.ts';
import { detectLocalNetwork } from './detectors/local-network.ts';
import { detectServerSideUpload } from './detectors/server-side.ts';
import { detectWebglParameters } from './detectors/webgl.ts';
import { detectWebrtcProbe } from './detectors/webrtc.ts';
import type { EventKind, PageEvent } from './events.ts';
import { type CompleteFinding, FINDING_IDS, TECHNIQUES } from './findings.ts';

export interface AnalyzeInput {
  /** URL of the top-level page the events were observed on. */
  pageUrl: string;
  /** Events in observation order. Findings refer to them by index. */
  events: readonly PageEvent[];
  options?: Partial<AnalyzeOptions>;
}

/**
 * Runs every detector over a page's events. Pure and deterministic: the same events always give
 * the same findings, in canonical order (technique, then finding id).
 */
export function analyze(input: AnalyzeInput): CompleteFinding[] {
  const byKind = new Map<EventKind, Indexed[]>();
  input.events.forEach((event, index) => {
    const bucket = byKind.get(event.kind) ?? [];
    bucket.push({ event, index });
    byKind.set(event.kind, bucket);
  });
  const ctx: DetectContext = {
    pageUrl: input.pageUrl,
    options: { ...DEFAULT_OPTIONS, ...input.options },
    events: input.events,
    byKind,
  };
  const findings = [
    ...detectAudio(ctx),
    ...detectCanvasReadback(ctx),
    ...detectWebglParameters(ctx),
    ...detectFontProbing(ctx),
    ...detectWebrtcProbe(ctx),
    ...detectLocalNetwork(ctx),
  ];
  findings.push(...detectServerSideUpload(ctx, findings));
  return findings.sort(
    (a, b) =>
      TECHNIQUES.indexOf(a.technique) - TECHNIQUES.indexOf(b.technique) ||
      FINDING_IDS.indexOf(a.id) - FINDING_IDS.indexOf(b.id),
  );
}
