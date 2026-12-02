/** Deployment settings for the dashboard; no host is hard-coded. */
export interface DashboardConfig {
  /**
   * Base URL of the statistics API: an http(s) URL, `//host/path`, or a path on the page's own
   * origin (`/` for its root). Empty means synthetic sample data.
   */
  readonly apiBase: string;
  readonly sourceUrl: string;
}

export const DEFAULT_SOURCE_URL = 'https://github.com/nunchi-dev/nunchi';

const PAGE = new URL('https://page.invalid/');

/**
 * The content security policy source for an API base: null when the base is a path on the page's
 * own origin, which `'self'` already covers. The base is resolved the way `fetch` resolves it, so
 * `//host/api` (and the `/\host` that browsers read the same way) is another host, named without
 * a scheme so that it takes the page's, and a scheme in capitals is still a scheme. Any scheme
 * other than http(s) is refused.
 */
export function apiSource(apiBase: string): string | null {
  if (apiBase === '') return null;
  const url = new URL(apiBase, PAGE);
  if (url.protocol !== 'https:' && url.protocol !== 'http:')
    throw new Error(`NUNCHI_REPORT_API_BASE must be an http(s) URL or a path, got ${apiBase}`);
  const explicit = /^[a-z][a-z\d+.-]*:/i.test(apiBase);
  if (!explicit && url.host === PAGE.host) return null;
  return explicit ? url.origin : url.host;
}

/** Trailing slashes go, but the root stays `/`: the API on the page's own origin, not no API. */
function apiBase(value: string | undefined): string {
  const trimmed = (value ?? '').trim();
  if (trimmed === '') return '';
  const base = trimmed.replace(/\/+$/, '') || '/';
  apiSource(base);
  return base;
}

export function readConfig(env: {
  readonly NUNCHI_REPORT_API_BASE?: string;
  readonly NUNCHI_REPORT_SOURCE_URL?: string;
}): DashboardConfig {
  return {
    apiBase: apiBase(env.NUNCHI_REPORT_API_BASE),
    sourceUrl: env.NUNCHI_REPORT_SOURCE_URL?.trim() || DEFAULT_SOURCE_URL,
  };
}
