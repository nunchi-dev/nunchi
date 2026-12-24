import { apiSource } from './config.js';

/**
 * Content-Security-Policy of the built dashboard: same-origin scripts, styles, fonts and images
 * only. The API's (or the snapshot's) origin is allowed for fetch when it lives on another host.
 */
export function contentSecurityPolicy(apiBase: string, snapshotUrl = ''): string {
  const source = apiSource(apiBase) ?? apiSource(snapshotUrl, 'NUNCHI_REPORT_SNAPSHOT_URL');
  const api = source ? ` ${source}` : '';
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data:",
    "font-src 'self'",
    `connect-src 'self'${api}`,
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join('; ');
}
