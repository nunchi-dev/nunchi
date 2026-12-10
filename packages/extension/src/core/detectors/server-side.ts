/**
 * Uploads after fingerprinting: a script that made fingerprinting calls later sent a request
 * carrying data (a body, a long query string, a beacon or a WebSocket). Commercial services send
 * raw attributes to their servers for matching (Luo et al., WWW 2026). The observer cannot see
 * inside the request, so the finding states only that the upload followed the calls.
 */

import type { CompleteFinding } from '../findings.ts';
import { num, str, uniqueSorted } from '../util.ts';
import { type DetectContext, eventsOf, type Indexed, makeFinding } from './common.ts';

const MAX_ENDPOINTS = 10;
const ALWAYS_UPLOAD_APIS = /sendBeacon|WebSocket/;

export function detectServerSideUpload(
  ctx: DetectContext,
  prior: readonly CompleteFinding[],
): CompleteFinding[] {
  // First evidence index per fingerprinting script.
  const fingerprintScripts = new Map<string, number>();
  const calls: number[] = [];
  for (const finding of prior) {
    if (finding.technique === 'local-network' || finding.confidence === 'low') continue;
    calls.push(...finding.basis);
    for (const index of finding.events) {
      const url = ctx.events[index]?.script?.url;
      if (!url) continue;
      const seen = fingerprintScripts.get(url);
      if (seen === undefined || index < seen) fingerprintScripts.set(url, index);
    }
  }
  if (fingerprintScripts.size === 0) return [];

  const uploads: Indexed[] = [];
  const endpoints: string[] = [];
  const apis: string[] = [];
  let maxBodyBytes = 0;
  for (const item of eventsOf(ctx, 'net.request')) {
    const script = item.event.script?.url;
    const since = script === undefined ? undefined : fingerprintScripts.get(script);
    if (since === undefined || item.index < since) continue;
    const url = str(item.event.data.url);
    if (!url) continue;
    const bodyBytes = num(item.event.data.bodyBytes) ?? 0;
    const query = queryLength(url);
    const carriesData =
      bodyBytes >= ctx.options.uploadMinBytes ||
      query >= ctx.options.uploadMinQueryLength ||
      ALWAYS_UPLOAD_APIS.test(item.event.api);
    if (!carriesData) continue;
    uploads.push(item);
    endpoints.push(endpointOf(url));
    apis.push(item.event.api);
    maxBodyBytes = Math.max(maxBodyBytes, bodyBytes);
  }
  if (uploads.length === 0) return [];
  return [
    makeFinding(
      'server-side.upload',
      'medium',
      {
        endpoints: uniqueSorted(endpoints).slice(0, MAX_ENDPOINTS),
        apis: uniqueSorted(apis),
        requests: uploads.length,
        maxBodyBytes,
      },
      uploads,
      calls,
    ),
  ];
}

function queryLength(url: string): number {
  try {
    return new URL(url).search.length;
  } catch {
    return 0;
  }
}

function endpointOf(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return url.slice(0, 200);
  }
}
