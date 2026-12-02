import type { DemoConfig } from './config.js';

/**
 * Content-Security-Policy of the built demo (docs/specs/demo-api.md, "The demo's CSP"). Scripts
 * come from the page's own origin only, so no third-party code can run even if someone adds a tag
 * by mistake. Beyond its own origin the page reaches exactly what the deployment configures:
 *
 * - the API origin, for fetch (`connect-src`);
 * - the capture server's CSS probes, when the API has another origin: the stylesheet
 *   `<API base>/cp/<nonce>/<version>/s.css` and the loads it triggers below the same path, as
 *   background images and `@font-face` fallbacks (`style-src`, `img-src`, `font-src`);
 * - the resolver probe: one host per page, `[<cache buster>.]<nonce label>.r.<zone>`, which the SDK
 *   loads as an image or a `no-cors` fetch (`img-src`, `connect-src`). Only hosts below the
 *   configured zone match; without a zone the policy names no wildcard at all.
 *
 * The host sources carry no scheme: on an HTTPS page they match HTTPS only, and a plain-HTTP lab
 * page may also load plain-HTTP probes.
 */
export function contentSecurityPolicy(config: Pick<DemoConfig, 'apiBase' | 'probeZone'>): string {
  const api = /^https?:\/\//.test(config.apiBase) ? new URL(config.apiBase) : null;
  const apiOrigin = api ? ` ${api.origin}` : '';
  // `;` and `,` end a directive or a policy, so they never go into a source unescaped.
  const basePath = api
    ? api.pathname.replace(/\/+$/, '').replace(/;/g, '%3B').replace(/,/g, '%2C')
    : '';
  const cssProbes = api ? ` ${api.origin}${basePath}/cp/` : '';
  const resolverProbe = config.probeZone ? ` *.r.${config.probeZone}` : '';
  return [
    "default-src 'self'",
    "script-src 'self'",
    `style-src 'self'${cssProbes}`,
    `img-src 'self' data: blob:${cssProbes}${resolverProbe}`,
    `font-src 'self'${cssProbes}`,
    `connect-src 'self'${apiOrigin}${resolverProbe}`,
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join('; ');
}
