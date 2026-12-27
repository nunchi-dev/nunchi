/**
 * Detection core shared by the extension and the Radar crawler: event formats, batch validation,
 * detectors and helpers. Pure TypeScript with no browser-extension or Node APIs.
 */

export {
  type ClassifiedUrl,
  classifyHost,
  classifyIceServerUrl,
  classifyUrl,
  isLocalTarget,
  type TargetClass,
} from './address.ts';
export { type AnalyzeInput, analyze } from './analyze.ts';
export { BATCH_LIMITS, DOC_ID, parseBatch, validateBatch } from './batch.ts';
export {
  type AnonymousContribution,
  type AnonymousFinding,
  type ContributionSink,
  disabledSink,
  toAnonymousContribution,
} from './contribution.ts';
export { describeNode } from './detectors/audio.ts';
export { type AnalyzeOptions, DEFAULT_OPTIONS, MAX_EVIDENCE } from './detectors/common.ts';
export {
  type AudioGraphData,
  type AudioNodeInfo,
  type AudioOutputData,
  type CanvasContextType,
  type CanvasReadbackData,
  type DocRef,
  EVENT_KINDS,
  type EventKind,
  type FontVia,
  type NetRequestData,
  OBSERVER_DOM_EVENT,
  OBSERVER_PROTOCOL_VERSION,
  type ObserverBatch,
  type ObserverEvent,
  type PageEvent,
  RADAR_BINDING_NAME,
  type ScriptRef,
} from './events.ts';
export {
  type CompleteFinding,
  type Confidence,
  type Facts,
  type FactValue,
  FINDING_IDS,
  FINDINGS,
  type Finding,
  type FindingId,
  type FindingMeta,
  observedTechniques,
  type ScriptEvidence,
  type Severity,
  severityRank,
  TECHNIQUES,
  type Technique,
  techniqueOf,
} from './findings.ts';
export { probedFamily, probedFamilyFromShorthand } from './fonts.ts';
export { sameSite, siteOf } from './site.ts';
export {
  firstPageFrame,
  formatFrame,
  pageFrames,
  parseStack,
  type StackFrame,
  toScriptRef,
} from './stack.ts';
export { hostOf } from './url.ts';
export { DETECTOR_VERSION } from './version.ts';
export { startedWorkers } from './workers.ts';
