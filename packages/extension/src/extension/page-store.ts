/**
 * Per-tab page state: the events observed since the top-level document started, and the findings
 * derived from them. Pure functions; the background script owns persistence and side effects.
 */

import { analyze } from '../core/analyze.ts';
import type { ObserverBatch, PageEvent } from '../core/events.ts';
import { type Finding, observedTechniques, severityRank } from '../core/findings.ts';
import { DETECTOR_VERSION } from '../core/version.ts';
import type { PageView } from './messages.ts';
import type { NotifyLevel } from './settings.ts';

/** Events kept per page. Later events are counted in `dropped`. */
export const MAX_PAGE_EVENTS = 6000;

export interface PageState {
  v: 1;
  tabId: number;
  url: string;
  startedAt: number;
  /** Relay id of the top-level document; batches from an earlier top document are ignored. */
  topDoc: string;
  events: PageEvent[];
  dropped: number;
  suppressed: Record<string, number>;
  documents: string[];
  findings: Finding[];
  /** Finding ids already announced by a notification for this page. */
  notified: string[];
}

export function newPage(tabId: number, url: string, topDoc: string, now: number): PageState {
  return {
    v: 1,
    tabId,
    url,
    startedAt: now,
    topDoc,
    events: [],
    dropped: 0,
    suppressed: {},
    documents: [],
    findings: [],
    notified: [],
  };
}

/** Appends a batch. Returns false when the batch belongs to an earlier top-level document. */
export function addBatch(
  state: PageState,
  batch: ObserverBatch,
  source: { relayDocId: string; top: boolean },
): boolean {
  if (source.top) {
    if (state.topDoc === '') state.topDoc = source.relayDocId;
    else if (source.relayDocId !== state.topDoc) return false;
  }
  if (!state.documents.includes(batch.doc.id)) state.documents.push(batch.doc.id);
  for (const [key, count] of Object.entries(batch.suppressed ?? {})) {
    state.suppressed[key] = (state.suppressed[key] ?? 0) + count;
  }
  addEvents(
    state,
    batch.events.map((event) => ({ ...event, doc: batch.doc })),
  );
  return true;
}

export function addEvents(state: PageState, events: readonly PageEvent[]): void {
  const room = Math.max(0, MAX_PAGE_EVENTS - state.events.length);
  state.events.push(...events.slice(0, room));
  state.dropped += Math.max(0, events.length - room);
  state.findings = analyze({ pageUrl: state.url, events: state.events });
}

/** Findings that should trigger a notification now, given the user's setting. */
export function pendingNotifications(state: PageState, level: NotifyLevel): Finding[] {
  if (level === 'off') return [];
  return state.findings.filter(
    (f) =>
      f.confidence !== 'low' &&
      !state.notified.includes(f.id) &&
      (level === 'all' || f.severity === 'high'),
  );
}

export interface Badge {
  text: string;
  color: string;
  count: number;
}

export function badgeFor(state: PageState | undefined): Badge {
  const findings = state?.findings.filter((f) => f.confidence !== 'low') ?? [];
  const count = observedTechniques(findings).length;
  const worst = findings.reduce((max, f) => Math.max(max, severityRank(f.severity)), 0);
  return {
    text: count > 0 ? String(count) : '',
    color: worst >= 3 ? '#B91C1C' : '#B45309',
    count,
  };
}

export function toView(state: PageState): PageView {
  const evidence: Record<number, PageEvent> = {};
  for (const finding of state.findings) {
    for (const index of finding.evidence) {
      const event = state.events[index];
      if (event) evidence[index] = event;
    }
  }
  return {
    tabId: state.tabId,
    url: state.url,
    startedAt: state.startedAt,
    findings: state.findings,
    techniques: observedTechniques(state.findings),
    evidence,
    eventCount: state.events.length,
    dropped: state.dropped,
    documents: state.documents.length,
    detectorVersion: DETECTOR_VERSION,
  };
}

/** Accepts a stored state only if it has the current shape. */
export function restorePage(raw: unknown): PageState | undefined {
  const state = raw as PageState | undefined;
  if (state?.v !== 1 || !Array.isArray(state.events) || typeof state.url !== 'string') {
    return undefined;
  }
  return state;
}
