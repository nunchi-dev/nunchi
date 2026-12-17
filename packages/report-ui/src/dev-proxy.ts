import type { IncomingMessage } from 'node:http';
import type { ProxyOptions } from 'vite';

/**
 * Settings for serving a server's statistics to the dev server and `vite preview` (never to a
 * build). They are read in vite.config.ts only and, unlike `NUNCHI_REPORT_*`, never reach the
 * page: the token stays in the Node process.
 */
export interface AdminProxyEnv {
  /** The URL of the server's admin listener (`-admin-listen`, often 127.0.0.1:9443 over http). */
  readonly NUNCHI_ADMIN_URL?: string;
  /** Its bearer token, if it has one: the variable `nunchi-server` reads it from too. */
  readonly NUNCHI_ADMIN_TOKEN?: string;
}

/** The operator endpoints of docs/specs/demo-api.md, the only paths the proxy forwards. */
export const OPERATOR_PATHS = ['/v1/stats', '/v1/anomalies'] as const;

/** Whether a Host header names this machine: what the admin listener itself insists on. */
export function loopbackHost(host: string | undefined): boolean {
  if (!host) return false;
  const name = host.replace(/:\d+$/, '').replace(/^\[(.*)\]$/, '$1');
  return /^(localhost|127(\.\d{1,3}){3}|::1|::ffff:127(\.\d{1,3}){3})$/i.test(name);
}

/**
 * Vite proxy entries that forward the operator endpoints to the admin listener with the token
 * added, or null when `NUNCHI_ADMIN_URL` is not set. The page then reads the statistics from its
 * own origin (`NUNCHI_REPORT_API_BASE=/`).
 *
 * Only GET requests for a loopback Host go through, so the token serves the browser on this
 * machine and not one that reaches the dev server over the network (`--host`); the rest answer
 * 404. The browser's Origin is the dev server's, on loopback, which the admin listener accepts.
 */
export function adminProxy(
  env: AdminProxyEnv,
  apiBase: string,
): Record<string, ProxyOptions> | null {
  const target = env.NUNCHI_ADMIN_URL?.trim();
  if (!target) return null;
  const url = new URL(target);
  if (url.protocol !== 'http:' && url.protocol !== 'https:')
    throw new Error(`NUNCHI_ADMIN_URL must be an http(s) URL, got ${target}`);
  if (apiBase !== '/')
    throw new Error(
      'NUNCHI_ADMIN_URL serves the statistics on the page origin: set NUNCHI_REPORT_API_BASE=/',
    );
  const token = env.NUNCHI_ADMIN_TOKEN?.trim();
  const entry: ProxyOptions = {
    target: url.origin,
    changeOrigin: true,
    ...(token ? { headers: { authorization: `Bearer ${token}` } } : {}),
    bypass: (req: IncomingMessage) =>
      req.method === 'GET' && loopbackHost(req.headers.host) ? undefined : false,
  };
  return Object.fromEntries(OPERATOR_PATHS.map((path) => [path, entry]));
}
