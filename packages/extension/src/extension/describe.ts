/**
 * Turns findings into localized display text. Pure: takes a `Translate` function, so the popup
 * uses `chrome.i18n` and the tests use the message catalogs directly.
 */

import type { FactValue, Finding, FindingId, Technique } from '../core/findings.ts';
import type { Translate } from './i18n.ts';

/** Every fact the detectors can emit; each needs a `fact_<name>` message. */
export const FACT_KEYS = [
  'chain',
  'readback',
  'processHandler',
  'contextClosed',
  'state',
  'runningForMs',
  'closedAfterMs',
  'contexts',
  'compressor',
  'length',
  'sampleRate',
  'readbacks',
  'methods',
  'canvases',
  'largest',
  'textDrawn',
  'detached',
  'ignored',
  'params',
  'debugExtension',
  'enumerationCalls',
  'webgpuAdapterInfo',
  'families',
  'via',
  'sample',
  'localFontAccess',
  'peerConnections',
  'stunServers',
  'turnServers',
  'candidateRead',
  'sdpRead',
  'targets',
  'classes',
  'apis',
  'requests',
  'endpoints',
  'maxBodyBytes',
] as const;

const DURATION_FACTS = new Set(['runningForMs', 'closedAfterMs']);
const BYTE_FACTS = new Set(['maxBodyBytes']);
const ARROW_FACTS = new Set(['chain']);

export function messageKey(id: FindingId | Technique, part?: string): string {
  const base = id.replace(/[.-]/g, '_');
  return part ? `finding_${base}_${part}` : `technique_${base}`;
}

export interface FactRow {
  label: string;
  value: string;
}

export interface FindingText {
  title: string;
  summary: string;
  technique: string;
  severity: string;
  confidence: string;
  facts: FactRow[];
}

export function describeFinding(finding: Finding, t: Translate): FindingText {
  return {
    title: t(messageKey(finding.id, 'title')),
    summary: t(messageKey(finding.id, 'summary')),
    technique: t(messageKey(finding.technique)),
    severity: t(`severity_${finding.severity}`),
    confidence: t(`confidence_${finding.confidence}`),
    facts: Object.entries(finding.facts)
      .filter(([, value]) => !(Array.isArray(value) && value.length === 0))
      .map(([key, value]) => ({ label: factLabel(key, t), value: formatFact(key, value, t) })),
  };
}

function factLabel(key: string, t: Translate): string {
  const label = t(`fact_${key}`);
  return label === `fact_${key}` ? key : label;
}

export function formatFact(key: string, value: FactValue, t: Translate): string {
  if (typeof value === 'boolean') return t(value ? 'value_yes' : 'value_no');
  if (typeof value === 'number') {
    if (DURATION_FACTS.has(key)) return t('unit_seconds', [formatSeconds(value)]);
    if (BYTE_FACTS.has(key)) return t('unit_bytes', [value]);
    return String(value);
  }
  if (Array.isArray(value)) return value.join(ARROW_FACTS.has(key) ? ' → ' : ', ');
  return value;
}

function formatSeconds(ms: number): string {
  const seconds = ms / 1000;
  return seconds >= 10 ? String(Math.round(seconds)) : seconds.toFixed(1);
}
