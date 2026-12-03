import { asBoolean, asString, readProp } from '../../core/read.js';
import type { SignalError } from '../../core/types.js';
import { settleAll } from '../_shared/util.js';

/**
 * Shared probes for codec support: `canPlayType` on a detached media element (never attached,
 * loaded or played), Media Source Extensions and Media Capabilities. Used by audio.codecs (A7)
 * and media.video-codecs (M1).
 */

/** `canPlayType` answers (`''`, `maybe`, `probably`) by MIME type; `null` without a media element. */
export function canPlayTypes(
  global: object,
  tag: 'audio' | 'video',
  types: readonly string[],
): Record<string, string | null> | null {
  const doc = readProp(global, 'document');
  const create = readProp(doc, 'createElement');
  if (typeof create !== 'function') return null;
  let element: unknown;
  try {
    element = (create as (name: string) => unknown).call(doc, tag);
  } catch {
    return null;
  }
  const canPlay = readProp(element, 'canPlayType');
  if (typeof canPlay !== 'function') return null;
  const answers: Record<string, string | null> = {};
  for (const type of types) {
    try {
      answers[type] = asString((canPlay as (type: string) => unknown).call(element, type));
    } catch {
      answers[type] = null;
    }
  }
  return answers;
}

/** `isTypeSupported` answers of a Media Source constructor (`MediaSource`, `ManagedMediaSource`). */
export function sourceSupport(
  global: object,
  constructorName: 'MediaSource' | 'ManagedMediaSource',
  types: readonly string[],
): Record<string, boolean | null> | null {
  const source = readProp(global, constructorName);
  const isTypeSupported = readProp(source, 'isTypeSupported');
  if (typeof isTypeSupported !== 'function') return null;
  const answers: Record<string, boolean | null> = {};
  for (const type of types) {
    try {
      answers[type] = asBoolean((isTypeSupported as (type: string) => unknown).call(source, type));
    } catch {
      answers[type] = null;
    }
  }
  return answers;
}

/** One Media Capabilities query: a stable label plus the configuration passed to the API. */
export interface CapabilityQuery {
  readonly label: string;
  readonly config: MediaDecodingConfiguration | MediaEncodingConfiguration;
}

/** `decodingInfo`/`encodingInfo` outcome. Errors (invalid or unknown configs) are kept per query. */
export interface CapabilityResult {
  readonly label: string;
  readonly supported: boolean | null;
  readonly smooth: boolean | null;
  readonly powerEfficient: boolean | null;
  readonly error: SignalError | null;
}

export async function mediaCapabilities(
  global: object,
  method: 'decodingInfo' | 'encodingInfo',
  queries: readonly CapabilityQuery[],
): Promise<CapabilityResult[] | null> {
  const capabilities = readProp(readProp(global, 'navigator'), 'mediaCapabilities');
  const query = readProp(capabilities, method);
  if (typeof query !== 'function') return null;
  const outcomes = await settleAll(queries, async (item) =>
    (query as (config: unknown) => Promise<unknown>).call(capabilities, item.config),
  );
  return outcomes.map(({ item, value, error }) => ({
    label: item.label,
    supported: asBoolean(readProp(value, 'supported')),
    smooth: asBoolean(readProp(value, 'smooth')),
    powerEfficient: asBoolean(readProp(value, 'powerEfficient')),
    error,
  }));
}
