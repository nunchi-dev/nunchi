/**
 * The origin Chromium gives each document that reports, which tells who made one without a URL of
 * its own (review findings radar-r6-3 and radar-r7-1): an about:blank document inherits the origin
 * of whoever navigated its frame there, or of the frame's container when nobody did, and a data:
 * or sandboxed one has an opaque origin. Pages can neither choose nor change it.
 *
 * Every batch is a call of Playwright's binding, and Chromium tells a DevTools session that asks
 * for that binding which execution context made each call, and what that context's origin is. So
 * a batch's document is known by the context its first batch came from. A document that Radar was
 * not listening to in time has no origin here, and cannot be placed by one.
 */

import { RADAR_BINDING_NAME } from '@nunchi/extension/core';
import type { CDPSession, Frame, Page } from 'playwright';
import { MAX_DOCUMENTS } from './frames.ts';

/** The raw binding behind Playwright's (see the observer's transport). */
const PLAYWRIGHT_BINDING = '__playwright__binding__';

/**
 * How a call with a batch begins: Playwright's message around the JSON of the batch, as the
 * observer writes both. Anything else that reaches the binding has no origin.
 */
const BATCH_CALL = new RegExp(
  `^\\{"name":"${RADAR_BINDING_NAME}","seq":-?\\d+,"serializedArgs":\\["\\{` +
    '\\\\"v\\\\":\\d+,\\\\"doc\\\\":\\{\\\\"id\\\\":\\\\"([0-9a-f]{16})\\\\"',
);

/** The id of the document whose batch a call of Playwright's binding carries. */
export function batchDocument(payload: string): string | undefined {
  return BATCH_CALL.exec(payload)?.[1];
}

export class OriginTracker {
  readonly #origins = new Map<string, string>();
  readonly #sessions = new WeakMap<Page | Frame, Promise<void>>();

  /** The origin of a document that reported, if it is http(s). */
  of(docId: string): string | undefined {
    const origin = this.#origins.get(docId);
    return origin !== undefined && /^https?:/.test(origin) ? origin : undefined;
  }

  /** Notes the document a call came from: the first call with a document's id is its own. */
  called(payload: string, origin: string | undefined): void {
    if (origin === undefined || this.#origins.size >= MAX_DOCUMENTS) return;
    const id = batchDocument(payload);
    if (id !== undefined && !this.#origins.has(id)) this.#origins.set(id, origin);
  }

  /**
   * Listens to a page and the frames in its process. Resolves when Chromium has confirmed it, so
   * wait for it before the page loads anything.
   */
  page(page: Page): Promise<void> {
    return this.#once(page, page);
  }

  /** Listens to a frame, if it is in a process of its own. */
  frame(frame: Frame): Promise<void> {
    return this.#once(frame.page(), frame);
  }

  /** One session for each target (review finding radar-r8-3). */
  #once(page: Page, target: Page | Frame): Promise<void> {
    const known = this.#sessions.get(target);
    if (known) return known;
    const watching = this.#watch(page, target);
    this.#sessions.set(target, watching);
    return watching;
  }

  async #watch(page: Page, target: Page | Frame): Promise<void> {
    try {
      const session = await page.context().newCDPSession(target);
      // A frame can move to another process.
      session.on('close', () => this.#sessions.delete(target));
      this.listen(session);
      await session.send('Runtime.enable');
      await session.send('Runtime.addBinding', { name: PLAYWRIGHT_BINDING });
    } catch {
      // A frame in its page's process, which the page's session covers, or one that is gone. It
      // can be in one of its own after it went to another site.
      this.#sessions.delete(target);
    }
  }

  /** Takes origins from the events of a DevTools session. */
  listen(session: Pick<CDPSession, 'on'>): void {
    const contexts = new Map<number, string>();
    session.on('Runtime.executionContextCreated', ({ context }) => {
      contexts.set(context.id, context.origin);
    });
    session.on('Runtime.executionContextDestroyed', ({ executionContextId }) => {
      contexts.delete(executionContextId);
    });
    session.on('Runtime.executionContextsCleared', () => contexts.clear());
    session.on('Runtime.bindingCalled', ({ name, payload, executionContextId }) => {
      if (name === PLAYWRIGHT_BINDING) this.called(payload, contexts.get(executionContextId));
    });
  }
}
