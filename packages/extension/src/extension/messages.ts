import type { ObserverBatch, PageEvent } from '../core/events.ts';
import type { Finding, Technique } from '../core/findings.ts';

/**
 * Sent by the relay when its document starts (`document_start`), or for a prerendered document
 * when it is activated.
 */
export interface DocStartMessage {
  type: 'nunchi:doc-start';
  url: string;
  top: boolean;
  relayDocId: string;
  /** The document was prerendered and has just been activated. */
  prerendered?: true;
}

/** Sent by the relay when its document is shown again from the back/forward cache. */
export interface DocShowMessage {
  type: 'nunchi:doc-show';
  url: string;
  top: boolean;
  relayDocId: string;
}

/** A validated observer batch forwarded by the relay. */
export interface BatchMessage {
  type: 'nunchi:batch';
  batch: ObserverBatch;
  relayDocId: string;
  top: boolean;
}

/** Asked by the popup. */
export interface GetPageMessage {
  type: 'nunchi:get-page';
  tabId: number;
}

/** What a relay sends. */
export type RelayMessage = DocStartMessage | DocShowMessage | BatchMessage;

/** Asked by the background of a tab's top-level document: which document is shown there? */
export interface WhoMessage {
  type: 'nunchi:who';
}

/**
 * Sent by the background to every document of a tab whose URL changed: one that was prerendering
 * may have been activated, and a page can stop the event that says so.
 */
export interface WakeMessage {
  type: 'nunchi:wake';
}

/** The top-level relay's answer to `WhoMessage`. */
export interface WhoAnswer {
  relayDocId: string;
  url: string;
}

export type ExtensionMessage = RelayMessage | GetPageMessage;

/** What the popup shows for a tab. */
export interface PageView {
  tabId: number;
  url: string;
  startedAt: number;
  findings: Finding[];
  techniques: Technique[];
  /** Evidence events referenced by the findings, by index. */
  evidence: Record<number, PageEvent>;
  eventCount: number;
  dropped: number;
  documents: number;
  detectorVersion: string;
}
