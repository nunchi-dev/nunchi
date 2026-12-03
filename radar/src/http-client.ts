/**
 * Minimal HTTP(S) GET for robots.txt and redirect pre-flights. Every request connects only to the
 * address the egress policy chose (egress.ts); redirects are never followed implicitly, the callers
 * decide hop by hop.
 */

import type { IncomingHttpHeaders } from 'node:http';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { decideEgress, defaultPort, type EgressPolicy, pinnedLookup } from './egress.ts';

export interface GetResult {
  url: string;
  status: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

export class EgressBlockedError extends Error {
  readonly url: string;
  readonly address: string;
  readonly target: string;

  constructor(url: string, address: string, target: string) {
    super(`blocked by the network policy: ${url} resolves to ${target} address ${address}`);
    this.url = url;
    this.address = address;
    this.target = target;
  }
}

export interface GetOptions {
  policy: EgressPolicy;
  userAgent: string;
  timeoutMs: number;
  /** Read at most this many body bytes; 0 reads headers only. */
  maxBodyBytes: number;
}

export async function egressGet(url: string, options: GetOptions): Promise<GetResult> {
  const parsed = new URL(url);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`unsupported scheme in ${url}`);
  }
  const port = Number(parsed.port || defaultPort(parsed.protocol));
  const decision = await decideEgress(options.policy, parsed.hostname, port);
  if (!decision.ok) {
    if (decision.reason === 'blocked') {
      throw new EgressBlockedError(url, decision.address, decision.target);
    }
    throw new Error(`could not resolve ${parsed.hostname}: ${decision.error}`);
  }
  // Connect only to the decided addresses, trying each in turn, while TLS still verifies the
  // certificate for the host name.
  const lookup = pinnedLookup(decision.addresses);
  const request = parsed.protocol === 'https:' ? httpsRequest : httpRequest;
  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  return new Promise<GetResult>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const settle = (error: Error | undefined, status = 0, headers: IncomingHttpHeaders = {}) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve({ url, status, headers, body: Buffer.concat(chunks) });
    };
    const req = request(
      {
        host,
        port,
        path: `${parsed.pathname}${parsed.search}`,
        method: 'GET',
        headers: { 'user-agent': options.userAgent, accept: '*/*' },
        // Node tries each address in turn (autoSelectFamily is on by default since Node 20).
        lookup,
        agent: false,
        // TLS verifies the certificate for the host name, not for the address connected to.
        ...(isIP(host) === 0 ? { servername: host } : {}),
      },
      (response) => {
        const done = () => settle(undefined, response.statusCode ?? 0, response.headers);
        if (options.maxBodyBytes <= 0) {
          done();
          response.destroy();
          return;
        }
        response.on('data', (chunk: Buffer) => {
          const room = options.maxBodyBytes - size;
          if (room > 0) chunks.push(chunk.subarray(0, room));
          size += chunk.length;
          if (size >= options.maxBodyBytes) {
            done();
            response.destroy();
          }
        });
        response.on('end', done);
        response.on('error', (error) => settle(error));
        response.on('close', () => settle(new Error('connection closed before the body ended')));
      },
    );
    // One deadline for the whole exchange, so a server dripping bytes cannot hold it open.
    const timer = setTimeout(() => {
      settle(new Error(`timeout after ${options.timeoutMs} ms`));
      req.destroy();
    }, options.timeoutMs);
    req.on('error', (error) => settle(error));
    req.end();
  });
}

export function redirectTarget(result: GetResult): string | undefined {
  if (result.status < 300 || result.status >= 400) return undefined;
  const location = result.headers.location;
  if (!location) return undefined;
  try {
    return new URL(location, result.url).href;
  } catch {
    return undefined;
  }
}
