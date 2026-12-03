import { apiSource } from './config.js';

/**
 * Content-Security-Policy of the built dashboard: same-origin scripts, styles, fonts and images
 * only. The API origin is allowed for fetch when the API lives on another host.
 */
export function contentSecurityPolicy(apiBase: string): string {
  const source = apiSource(apiBase);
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
