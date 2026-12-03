/**
 * Minimal HTTP(S) GET for robots.txt and redirect pre-flights. Every request connects only to the
 * address the egress policy chose (egress.ts); redirects are never followed implicitly, the callers
 * decide hop by hop.
 *
 * Node verifies the server's certificate. When that fails only because the server left an
 * intermediate certificate out of its chain, the intermediate is fetched from the URL the
 * certificate names, under the same network policy, and the request is made again with the same
 * verification (tls-issuers.ts): browsers load such sites, so Radar has to be able to read their
 * robots.txt. A certificate that does not verify is reported as a TlsVerificationError, apart from
 * a server that cannot be reached; nothing is requested from such a server.
 */

import type { X509Certificate } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import { decideEgress, defaultPort, type EgressPolicy, pinnedLookup } from './egress.ts';
import {
  defaultRoots,
  findMissingIssuers,
  isCertificateError,
  isMissingIssuer,
  sentChain,
} from './tls-issuers.ts';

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

/** The server's certificate did not verify, so nothing was requested from it. */
export class TlsVerificationError extends Error {
  readonly url: string;
  /** Node's verification error, such as CERT_HAS_EXPIRED. */
  readonly code: string;

  /** `detail` says why a chain with a missing issuer could not be completed. */
  constructor(url: string, cause: Error & { code: string }, detail?: string) {
    // Node appends advice for its own command line after a semicolon.
    const what = cause.message.split(';')[0] ?? cause.message;
    super(
      `the certificate of ${new URL(url).host} did not verify (${cause.code}: ${what})${detail ? `; ${detail}` : ''}`,
    );
    this.url = url;
    this.code = cause.code;
  }
}

export interface GetOptions {
  policy: EgressPolicy;
  userAgent: string;
  /** One deadline for everything the request needs, a fetch of a missing issuer included. */
  timeoutMs: number;
  /** Read at most this many body bytes; 0 reads headers only. */
  maxBodyBytes: number;
  /**
   * Root certificates (PEM) to trust instead of the ones Node trusts by default. For tests; an
   * operator adds a root with NODE_EXTRA_CA_CERTS.
   */
  roots?: readonly string[];
}

/** Issuer certificates are a few kilobytes; nothing larger is read from a "CA Issuers" URL. */
const MAX_ISSUER_BYTES = 64 * 1024;

/** Where one request connects: only to the addresses the egress policy decided on. */
interface Endpoint {
  url: string;
  secure: boolean;
  host: string;
  port: number;
  path: string;
  lookup: LookupFunction;
}

async function endpointFor(url: string, policy: EgressPolicy): Promise<Endpoint> {
  const parsed = new URL(url);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`unsupported scheme in ${url}`);
  }
  const port = Number(parsed.port || defaultPort(parsed.protocol));
  const decision = await decideEgress(policy, parsed.hostname, port);
  if (!decision.ok) {
    if (decision.reason === 'blocked') {
      throw new EgressBlockedError(url, decision.address, decision.target);
    }
    throw new Error(`could not resolve ${parsed.hostname}: ${decision.error}`);
  }
  return {
    url,
    secure: parsed.protocol === 'https:',
    host: parsed.hostname.replace(/^\[|\]$/g, ''),
    port,
    path: `${parsed.pathname}${parsed.search}`,
    // Connect only to the decided addresses, trying each in turn, while TLS still verifies the
    // certificate for the host name.
    lookup: pinnedLookup(decision.addresses),
  };
}

/** TLS verifies the certificate for the host name, not for the address connected to. */
function serverName(host: string): { servername?: string } {
  return isIP(host) === 0 ? { servername: host } : {};
}

function timeLeft(deadline: number): number {
  return Math.max(0, deadline - Date.now());
}

export async function egressGet(url: string, options: GetOptions): Promise<GetResult> {
  const endpoint = await endpointFor(url, options.policy);
  const deadline = Date.now() + options.timeoutMs;
  try {
    return await exchange(endpoint, options, deadline, options.roots);
  } catch (error) {
    if (!isCertificateError(error)) throw error;
    if (!isMissingIssuer(error)) throw new TlsVerificationError(url, error);
    const roots = options.roots ?? defaultRoots();
    let issuers: string[];
    try {
      issuers = await findMissingIssuers({
        chain: await sentCertificates(endpoint, options, deadline),
        roots,
        fetch: (issuerUrl) => fetchIssuer(issuerUrl, options, deadline),
      });
    } catch (reason) {
      throw new TlsVerificationError(url, error, (reason as Error).message);
    }
    try {
      return await exchange(endpoint, options, deadline, [...roots, ...issuers]);
    } catch (again) {
      throw isCertificateError(again) ? new TlsVerificationError(url, again) : again;
    }
  }
}

/** One request and its response, verified against `roots` (Node's default roots when omitted). */
function exchange(
  endpoint: Endpoint,
  options: GetOptions,
  deadline: number,
  roots: readonly string[] | undefined,
): Promise<GetResult> {
  const request = endpoint.secure ? httpsRequest : httpRequest;
  return new Promise<GetResult>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const settle = (error: Error | undefined, status = 0, headers: IncomingHttpHeaders = {}) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve({ url: endpoint.url, status, headers, body: Buffer.concat(chunks) });
    };
    const req = request(
      {
        host: endpoint.host,
        port: endpoint.port,
        path: endpoint.path,
        method: 'GET',
        headers: { 'user-agent': options.userAgent, accept: '*/*' },
        // Node tries each address in turn (autoSelectFamily is on by default since Node 20).
        lookup: endpoint.lookup,
        agent: false,
        ...(endpoint.secure ? serverName(endpoint.host) : {}),
        ...(endpoint.secure && roots ? { ca: [...roots] } : {}),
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
    }, timeLeft(deadline));
    req.on('error', (error) => settle(error));
    req.end();
  });
}

/**
 * The certificates a server sends, read from a handshake on which nothing else is exchanged.
 * Verification is off for this one connection because its only purpose is to see the chain that
 * failed to verify; whether the server is trusted is decided by the verified request afterwards.
 */
function sentCertificates(
  endpoint: Endpoint,
  options: GetOptions,
  deadline: number,
): Promise<X509Certificate[]> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const socket = tlsConnect({
      host: endpoint.host,
      port: endpoint.port,
      lookup: endpoint.lookup,
      ...serverName(endpoint.host),
      rejectUnauthorized: false,
    });
    const settle = (error: Error | undefined, chain: X509Certificate[] = []) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error);
      else resolve(chain);
    };
    const timer = setTimeout(
      () => settle(new Error(`timeout after ${options.timeoutMs} ms`)),
      timeLeft(deadline),
    );
    socket.on('secureConnect', () => {
      try {
        settle(undefined, sentChain(socket.getPeerCertificate(true)));
      } catch (error) {
        settle(error as Error);
      }
    });
    socket.on('error', (error) => settle(error));
  });
}

/**
 * The body of a "CA Issuers" URL. Such a URL is always http (tls-issuers.ts), so this request has
 * no certificate of its own to verify, and the network policy applies to it like to any other: a
 * certificate cannot point Radar at a local address. A redirect is not followed.
 */
async function fetchIssuer(url: string, options: GetOptions, deadline: number): Promise<Buffer> {
  const endpoint = await endpointFor(url, options.policy);
  if (endpoint.secure) throw new Error('not an http URL');
  const result = await exchange(
    endpoint,
    { ...options, maxBodyBytes: MAX_ISSUER_BYTES },
    deadline,
    undefined,
  );
  if (result.status !== 200) throw new Error(`HTTP ${result.status}`);
  return result.body;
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
