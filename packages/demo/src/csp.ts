import { apiLocation, type DemoConfig } from './config.js';

/**
 * Content-Security-Policy of the built demo (docs/specs/demo-api.md, "The demo's CSP"). Scripts
 * come from the page's own origin only, so no third-party code can run even if someone adds a tag
 * by mistake. Beyond its own origin the page reaches exactly what the deployment configures:
 *
 * - the API origin, for fetch (`connect-src`);
 * - the capture server's CSS probes, when the API has another origin: the stylesheet
 *   `<API base>/cp/<nonce>/<version>/s.css` and the loads it triggers below the same path, as
 *   background images and `@font-face` fallbacks (`style-src`, `img-src`, `font-src`);
 * - the resolver probe: one host per page, `https://<nonce label>.r.<zone>/r.gif`, which the SDK
 *   loads as an image or a `no-cors` fetch (`img-src`, `connect-src`). Only hosts below the configured
 *   zone match, over HTTPS, which the probe always uses (docs/specs/dedup.md, "Probe parameters"),
 *   and on the port that the zone names, or 443. Without a zone the policy names no wildcard.
 */
export function contentSecurityPolicy(config: Pick<DemoConfig, 'apiBase' | 'probeZone'>): string {
  const api = apiLocation(config.apiBase);
  const apiOrigin = api ? ` ${api.source}` : '';
  // `;` and `,` end a directive or a policy, so they never go into a source unescaped.
  const basePath = api ? api.path.replace(/;/g, '%3B').replace(/,/g, '%2C') : '';
  const cssProbes = api ? ` ${api.source}${basePath}/cp/` : '';
  const resolverProbe = config.probeZone ? ` https://*.r.${config.probeZone}` : '';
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
