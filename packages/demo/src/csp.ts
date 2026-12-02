/**
 * Content-Security-Policy of the built demo: same-origin scripts, styles, fonts and images only, so
 * no third-party code can run even if someone adds a tag by mistake. The API origin is allowed for
 * fetch when the API lives on another host.
 */
export function contentSecurityPolicy(apiBase: string): string {
  const api = /^https?:\/\//.test(apiBase) ? ` ${new URL(apiBase).origin}` : '';
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data: blob:",
    "font-src 'self'",
    `connect-src 'self'${api}`,
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join('; ');
}
