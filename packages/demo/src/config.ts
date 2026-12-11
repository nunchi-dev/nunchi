import { isPersonaId, type PersonaId } from './mock/personas.js';

/** Deployment settings. The public domain is not decided yet, so nothing here is hard-coded to one. */
export interface DemoConfig {
  /** Origin for share links and Open Graph URLs; empty means the page's own origin. */
  readonly publicOrigin: string;
  /**
   * Base URL of the Nunchi server API: an http(s) URL, `//host/path`, or a path on the page's own
   * origin (`/` for its root). Empty means the sample data source.
   */
  readonly apiBase: string;
  /** Where the server code can be read. */
  readonly sourceUrl: string;
  /** Sample browser shown when no API is configured. */
  readonly samplePersona: PersonaId;
  /**
   * DNS zone of the resolver probe (the probe server's `-dns-zone`), with the port that browsers
   * reach its HTTPS on when that is not 443; empty when the deployment runs no resolver probe. The
   * content security policy allows the probe hosts `https://*.r.<zone>`, on that port alone, and
   * nothing else outside the page and the API.
   */
  readonly probeZone: string;
}

export interface ConfigEnv {
  readonly NUNCHI_DEMO_PUBLIC_ORIGIN?: string;
  readonly NUNCHI_DEMO_API_BASE?: string;
  readonly NUNCHI_DEMO_SOURCE_URL?: string;
  readonly NUNCHI_DEMO_SAMPLE_PERSONA?: string;
  readonly NUNCHI_DEMO_PROBE_ZONE?: string;
}

export const DEFAULT_SOURCE_URL = 'https://github.com/nunchi-dev/nunchi/tree/main/server';

function trimOrigin(value: string | undefined): string {
  const trimmed = (value ?? '').trim().replace(/\/+$/, '');
  if (trimmed === '') return '';
  const url = new URL(trimmed);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error(`NUNCHI_DEMO_PUBLIC_ORIGIN must be an http(s) origin, got ${trimmed}`);
  }
  return url.origin;
}

/** Where the API is, as the content security policy needs it. */
export interface ApiLocation {
  /** The origin, or the host when the base has no scheme and so takes the page's. */
  readonly source: string;
  /** The base path, without a trailing slash. */
  readonly path: string;
}

const PAGE = new URL('https://page.invalid/');

/**
 * Where an API base points: null when it is a path on the page's own origin, which `'self'`
 * already covers. The base is resolved the way `fetch` resolves it, so `//host/api` (and the
 * `/\host` that browsers read the same way) is another host, and a scheme in capitals is still a
 * scheme. Any scheme other than http(s) is refused.
 */
export function apiLocation(apiBase: string): ApiLocation | null {
  if (apiBase === '') return null;
  const url = new URL(apiBase, PAGE);
  if (url.protocol !== 'https:' && url.protocol !== 'http:')
    throw new Error(`NUNCHI_DEMO_API_BASE must be an http(s) URL or a path, got ${apiBase}`);
  const explicit = /^[a-z][a-z\d+.-]*:/i.test(apiBase);
  if (!explicit && url.host === PAGE.host) return null;
  return { source: explicit ? url.origin : url.host, path: url.pathname.replace(/\/+$/, '') };
}

/** Trailing slashes go, but the root stays `/`: the API on the page's own origin, not no API. */
function apiBase(value: string | undefined): string {
  const trimmed = (value ?? '').trim();
  if (trimmed === '') return '';
  const base = trimmed.replace(/\/+$/, '') || '/';
  apiLocation(base);
  return base;
}

const DNS_LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * A DNS zone, optionally with a port: `probe.example.net`, `probe.localhost:8080`. Anything else
 * is refused, because the value becomes a wildcard source of the content security policy.
 */
function probeZone(value: string | undefined): string {
  const raw = (value ?? '').trim().toLowerCase();
  if (raw === '') return '';
  const [name = '', port, ...rest] = raw.split(':');
  const labels = name.replace(/\.$/, '').split('.');
  const validName =
    labels.length >= 2 &&
    name.length <= 253 &&
    labels.every((label) => DNS_LABEL.test(label)) &&
    /[a-z]/.test(labels.at(-1) ?? '');
  const validPort = port === undefined || (/^[1-9]\d{0,4}$/.test(port) && Number(port) <= 65535);
  if (rest.length > 0 || !validName || !validPort) {
    throw new Error(
      `NUNCHI_DEMO_PROBE_ZONE must be a DNS zone such as probe.example.net, got ${raw}`,
    );
  }
  return port === undefined ? labels.join('.') : `${labels.join('.')}:${port}`;
}

export function readConfig(env: ConfigEnv): DemoConfig {
  const persona = env.NUNCHI_DEMO_SAMPLE_PERSONA?.trim() ?? '';
  return {
    publicOrigin: trimOrigin(env.NUNCHI_DEMO_PUBLIC_ORIGIN),
    apiBase: apiBase(env.NUNCHI_DEMO_API_BASE),
    sourceUrl: env.NUNCHI_DEMO_SOURCE_URL?.trim() || DEFAULT_SOURCE_URL,
    samplePersona: isPersonaId(persona) ? persona : 'windows-chrome',
    probeZone: probeZone(env.NUNCHI_DEMO_PROBE_ZONE),
  };
}

/** The origin to put in share links: the configured one, else the page's. */
export function shareOrigin(config: DemoConfig, pageOrigin: string): string {
  return config.publicOrigin || pageOrigin;
}
