/**
 * Script and document responses of a visit, with the SHA-256 of their bodies. Bodies are held until
 * the visit's evidence is accepted (`commit`) and then written to the run's content-addressed blob
 * store; a visit discarded because robots.txt disallows one of its pages stores nothing
 * (`discard`). Documents are kept for inline scripts. Responses written by the filtering proxy
 * itself (policy refusals) are listed but never stored.
 */

import type { Response } from 'playwright';
import { PROXY_MARKER } from './proxy.ts';
import { type RunStore, sha256Hex } from './store.ts';

export interface ScriptRecord {
  url: string;
  type: 'script' | 'document';
  status: number;
  contentType?: string;
  sha256?: string;
  bytes?: number;
  frameUrl?: string;
  /** The response came from Radar's proxy (a refusal), not from the site. */
  proxy?: string;
  error?: string;
}

const MAX_BODY_BYTES = 16 * 1024 * 1024;
/** A body that has not arrived by then is recorded without it (the context normally closes first). */
const BODY_TIMEOUT_MS = 30_000;
/** Bodies held per visit before they are written; beyond it only hashes are kept. */
const MAX_HELD_BYTES = 96 * 1024 * 1024;

interface Captured {
  record: ScriptRecord;
  body?: Buffer;
}

export class ScriptCollector {
  private readonly store: RunStore;
  private readonly pending: Promise<Captured>[] = [];
  private held = 0;

  constructor(store: RunStore) {
    this.store = store;
  }

  onResponse(response: Response): void {
    const type = response.request().resourceType();
    if (type !== 'script' && type !== 'document') return;
    this.pending.push(this.capture(response, type));
  }

  /** Writes the held bodies and returns the records. */
  async commit(): Promise<ScriptRecord[]> {
    const captured = await Promise.all(this.pending);
    for (const item of captured) {
      if (item.body) await this.store.putBlob(item.body);
    }
    return captured.map((c) => c.record);
  }

  /** Drops everything captured; nothing is written. */
  async discard(): Promise<void> {
    await Promise.allSettled(this.pending);
    this.pending.length = 0;
  }

  private async capture(response: Response, type: 'script' | 'document'): Promise<Captured> {
    const record: ScriptRecord = { url: response.url(), type, status: response.status() };
    const headers = response.headers();
    const contentType = headers['content-type'];
    if (contentType) record.contentType = contentType;
    const proxy = headers[PROXY_MARKER];
    if (proxy) {
      record.proxy = proxy;
      return { record };
    }
    try {
      const frameUrl = response.frame().url();
      if (frameUrl) record.frameUrl = frameUrl;
    } catch {
      // Service-worker responses have no frame.
    }
    if (record.status >= 300 && record.status < 400) return { record };
    try {
      const body = await bounded(response.body(), BODY_TIMEOUT_MS);
      record.bytes = body.length;
      if (body.length > MAX_BODY_BYTES) return { record };
      record.sha256 = sha256Hex(body);
      if (this.held + body.length > MAX_HELD_BYTES) return { record };
      this.held += body.length;
      return { record, body };
    } catch (error) {
      record.error = (error as Error).message.split('\n')[0] ?? 'body unavailable';
      return { record };
    }
  }
}

async function bounded<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`body not received within ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
