import { describe, expect, it } from 'vitest';
import {
  type Held,
  holdRequest,
  MAX_PENDING_REQUESTS,
  PENDING_REQUEST_MS,
  PRERENDER_REQUEST_MS,
  restoreRequests,
  takeRequests,
} from '../../src/extension/pending.ts';

const request = (documentId: string, timeStamp: number, prerender = false): Held => ({
  documentId,
  timeStamp,
  prerender,
});

describe('held requests', () => {
  // Review finding extension-docs-r2-3: a prerendered page can be shown minutes after it loaded.
  it('keeps the requests of a prerendering page until it can be shown', () => {
    let waiting = holdRequest([], request('prerendered', 0, true), 0);
    waiting = holdRequest(waiting, request('preloaded', 0), 0);
    // Later requests prune the queue: the ordinary one expired, the prerendered one still waits.
    waiting = holdRequest(waiting, request('other', PENDING_REQUEST_MS), PENDING_REQUEST_MS);
    expect(waiting.map((r) => r.documentId)).toEqual(['prerendered', 'other']);
    const shown = takeRequests(waiting, 'prerendered', PRERENDER_REQUEST_MS - 1);
    expect(shown.mine.map((r) => r.documentId)).toEqual(['prerendered']);
    expect(shown.rest).toEqual([]);
  });

  it('gives prerendering pages their own room', () => {
    let waiting: Held[] = [];
    for (let i = 0; i <= MAX_PENDING_REQUESTS; i++)
      waiting = holdRequest(waiting, request(`d${i}`, 0), 0);
    expect(waiting).toHaveLength(MAX_PENDING_REQUESTS);
    waiting = holdRequest(waiting, request('prerendered', 0, true), 0);
    expect(waiting).toHaveLength(MAX_PENDING_REQUESTS + 1);
    expect(waiting.at(-1)?.documentId).toBe('prerendered');
  });

  it('hands a document all its requests, whatever their age', () => {
    const waiting = [request('slow', 0), request('other', 0)];
    const { mine, rest } = takeRequests(waiting, 'slow', PENDING_REQUEST_MS * 2);
    expect(mine.map((r) => r.documentId)).toEqual(['slow']);
    expect(rest).toEqual([]);
  });
});

describe('held requests after a restart of the background', () => {
  // Third round of extension-docs-1 and extension-docs-r2-3: the background stopped while a page
  // prerendered, and its held requests were in memory only.
  it('reads back the stored queue, without what expired or is not a request', () => {
    const stored = {
      documentId: 'prerendered',
      timeStamp: 0,
      prerender: true,
      url: 'http://localhost:8080/local.png',
      method: 'GET',
      target: 'loopback',
      type: 'image',
      frameId: 0,
    };
    const raw = JSON.parse(
      JSON.stringify([
        stored,
        { ...stored, documentId: 'preloaded', prerender: false },
        { ...stored, url: 42 },
        'junk',
      ]),
    );
    const restored = restoreRequests(raw, PENDING_REQUEST_MS + 1);
    expect(restored).toEqual([{ ...stored, documentUrl: undefined }]);
    expect(takeRequests(restored, 'prerendered', PENDING_REQUEST_MS + 1).mine).toHaveLength(1);
    expect(restoreRequests(raw, PRERENDER_REQUEST_MS)).toEqual([]);
    expect(restoreRequests(undefined, 0)).toEqual([]);
  });
});
