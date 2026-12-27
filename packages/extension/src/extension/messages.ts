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
  /**
   * The document's origin as the relay reads it in the isolated world, where the page cannot
   * change it. The background prefers the browser's own word (`MessageSender.origin`, Chromium).
   */
  origin?: string;
  /**
   * For a sandboxed `srcdoc` document (its own origin is `null`), the origin of the frame that
   * holds it, as the relay reads it in the isolated world (`location.ancestorOrigins`).
   */
  parentOrigin?: string;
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
  /** Workers, service workers and worklets the page started, whose code is not observed. */
  workers: number;
  detectorVersion: string;
}
