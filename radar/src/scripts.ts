/**
 * Script and document responses of a visit, with the SHA-256 of their bodies. Bodies go to the
 * run's content-addressed blob store, so the code that made a fingerprinting call can be read and
 * compared later; documents are kept for inline scripts.
 */

import type { Response } from 'playwright';
import type { RunStore } from './store.ts';

export interface ScriptRecord {
  url: string;
  type: 'script' | 'document';
  status: number;
  contentType?: string;
  sha256?: string;
  bytes?: number;
  frameUrl?: string;
  error?: string;
}

const MAX_BODY_BYTES = 16 * 1024 * 1024;

export class ScriptCollector {
  private readonly store: RunStore;
  private readonly pending: Promise<ScriptRecord | undefined>[] = [];

  constructor(store: RunStore) {
    this.store = store;
  }

  onResponse(response: Response): void {
    const type = response.request().resourceType();
    if (type !== 'script' && type !== 'document') return;
    this.pending.push(this.capture(response, type));
  }

  async drain(): Promise<ScriptRecord[]> {
    const records = await Promise.all(this.pending);
    return records.filter((r): r is ScriptRecord => r !== undefined);
  }

  private async capture(response: Response, type: 'script' | 'document'): Promise<ScriptRecord> {
    const record: ScriptRecord = { url: response.url(), type, status: response.status() };
    const contentType = response.headers()['content-type'];
    if (contentType) record.contentType = contentType;
    try {
      const frameUrl = response.frame().url();
      if (frameUrl) record.frameUrl = frameUrl;
    } catch {
      // Service-worker responses have no frame.
    }
    if (record.status >= 300 && record.status < 400) return record;
    try {
      const body = await response.body();
      record.bytes = body.length;
      if (body.length <= MAX_BODY_BYTES) record.sha256 = await this.store.putBlob(body);
    } catch (error) {
      record.error = (error as Error).message.split('\n')[0] ?? 'body unavailable';
    }
    return record;
  }
}
