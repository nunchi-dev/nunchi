import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Connect, Plugin } from 'vite';

/**
 * Settings for serving a server's statistics to the dev server and `vite preview` (never to a
 * build). They are read in vite.config.ts only and, unlike `NUNCHI_REPORT_*`, never reach the
 * page: the token stays in the Node process.
 */
export interface AdminProxyEnv {
  /** The URL of the server's admin listener (`-admin-listen`, 127.0.0.1:9443 in Compose). */
  readonly NUNCHI_ADMIN_URL?: string;
  /** Its bearer token, if it has one: the variable `nunchi-server` reads it from too. */
  readonly NUNCHI_ADMIN_TOKEN?: string;
}

/**
 * The operator endpoints of docs/specs/demo-api.md and their query parameters: the only requests
 * the relay makes, whatever it is asked for.
 */
export const OPERATOR_ENDPOINTS: Readonly<Record<string, readonly string[]>> = {
  '/v1/stats': ['from', 'to', 'minCount', 'fingerprint'],
  '/v1/anomalies': ['os', 'kind', 'severity', 'cursor', 'limit'],
};

/** How long the relay waits for the admin listener. */
const UPSTREAM_TIMEOUT_MS = 30_000;

/** Whether a Host header names this machine: what the admin listener itself insists on. */
export function loopbackHost(host: string | undefined): boolean {
  if (!host) return false;
  const name = host.replace(/:\d+$/, '').replace(/^\[(.*)\]$/, '$1');
  return /^(localhost|127(\.\d{1,3}){3}|::1|::ffff:127(\.\d{1,3}){3})$/i.test(name);
}

/** Whether a socket's peer address is this machine. */
export function loopbackAddress(address: string | undefined): boolean {
  if (!address) return false;
  return /^(127(\.\d{1,3}){3}|::1|::ffff:127(\.\d{1,3}){3})$/i.test(address);
}

/**
 * The admin-listener path and query for a request's raw URL, or null unless the path is exactly
 * one of the operator endpoints. The path is compared as sent, before any decoding, so dot
 * segments, encoded characters and trailing parts never match; the query keeps only the
 * endpoint's own parameters, each once, and is rebuilt.
 */
export function relayPath(rawUrl: string | undefined): string | null {
  if (!rawUrl) return null;
  const mark = rawUrl.indexOf('?');
  const path = mark === -1 ? rawUrl : rawUrl.slice(0, mark);
  const allowed = Object.hasOwn(OPERATOR_ENDPOINTS, path) ? OPERATOR_ENDPOINTS[path] : undefined;
  if (!allowed) return null;
  const given = new URLSearchParams(mark === -1 ? '' : rawUrl.slice(mark + 1));
  const kept = new URLSearchParams();
  for (const [key, value] of given) {
    if (!allowed.includes(key) || kept.has(key)) return null;
    kept.set(key, value);
  }
  const search = kept.toString();
  return search ? `${path}?${search}` : path;
}

/** Whether a raw URL is under one of the operator endpoints, so that it must not reach the SPA. */
function underOperatorPath(rawUrl: string): boolean {
  return Object.keys(OPERATOR_ENDPOINTS).some((path) => rawUrl.startsWith(path));
}

function problem(res: ServerResponse, status: number, title: string): void {
  res.statusCode = status;
  res.setHeader('content-type', 'application/problem+json');
  res.setHeader('cache-control', 'no-store');
  res.end(JSON.stringify({ type: 'about:blank', status, title }));
}

/**
 * Connect middleware that answers the operator endpoints from the admin listener. Requests whose
 * raw URL starts with an endpoint path are always answered here: with the listener's answer when
 * the request is a GET from this machine (peer address and Host both loopback) for exactly an
 * endpoint path, and with 404 otherwise. The relay itself requests only those two paths, so the
 * token never reaches another route of the listener. Everything else goes on to Vite.
 */
export function adminRelayMiddleware(
  origin: string,
  token: string | undefined,
  fetchImpl: typeof fetch = fetch,
): Connect.NextHandleFunction {
  return (req: IncomingMessage, res: ServerResponse, next: Connect.NextFunction) => {
    const raw = req.url ?? '';
    if (!underOperatorPath(raw)) {
      next();
      return;
    }
    const path = relayPath(raw);
    if (
      path === null ||
      req.method !== 'GET' ||
      !loopbackAddress(req.socket.remoteAddress) ||
      !loopbackHost(req.headers.host)
    ) {
      problem(res, 404, 'Not Found');
      return;
    }
    void (async () => {
      let upstream: Response;
      try {
        upstream = await fetchImpl(new URL(path, origin), {
          headers: {
            accept: 'application/json',
            ...(token ? { authorization: `Bearer ${token}` } : {}),
          },
          redirect: 'manual',
          signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
        });
      } catch {
        problem(res, 502, 'The admin listener did not answer');
        return;
      }
      if (upstream.status >= 300 && upstream.status < 400) {
        problem(res, 502, 'The admin listener answered with a redirect');
        return;
      }
      const body = Buffer.from(await upstream.arrayBuffer());
      res.statusCode = upstream.status;
      res.setHeader('content-type', upstream.headers.get('content-type') ?? 'application/json');
      res.setHeader('cache-control', 'no-store');
      res.end(body);
    })().catch(() => {
      if (!res.headersSent) problem(res, 502, 'The admin listener did not answer');
      else res.end();
    });
  };
}

/**
 * A Vite plugin that serves the operator endpoints on the dev server and `vite preview` from the
 * admin listener, with the token added, or null when `NUNCHI_ADMIN_URL` is not set. The page then
 * reads the statistics from its own origin (`NUNCHI_REPORT_API_BASE=/`). Requests from other
 * machines get 404, also with `--host` and whatever Host header they send.
 */
export function adminRelay(env: AdminProxyEnv, apiBase: string): Plugin | null {
  const target = env.NUNCHI_ADMIN_URL?.trim();
  if (!target) return null;
  const url = new URL(target);
  if (url.protocol !== 'http:' && url.protocol !== 'https:')
    throw new Error(`NUNCHI_ADMIN_URL must be an http(s) URL, got ${target}`);
  if (apiBase !== '/')
    throw new Error(
      'NUNCHI_ADMIN_URL serves the statistics on the page origin: set NUNCHI_REPORT_API_BASE=/',
    );
  const middleware = adminRelayMiddleware(url.origin, env.NUNCHI_ADMIN_TOKEN?.trim() || undefined);
  return {
    name: 'nunchi-report-admin-relay',
    apply: 'serve',
    // Added directly, so it runs before Vite's own middleware (and its SPA fallback).
    configureServer(server) {
      server.middlewares.use(middleware);
    },
    configurePreviewServer(server) {
      server.middlewares.use(middleware);
    },
  };
}
