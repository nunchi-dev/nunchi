/**
 * A forward proxy on 127.0.0.1 that carries all browser traffic of one visit and applies the
 * egress policy to the address each connection actually goes to (egress.ts). It sees every hop of
 * a redirect chain, every name resolution and, with Chromium's
 * `--force-webrtc-ip-handling-policy=disable_non_proxied_udp`, WebRTC's TCP connections, none of
 * which the browser's own request routing exposes.
 *
 * Refusals are logged as blocked requests. Responses the proxy writes itself carry the
 * `x-radar-proxy` header so the visit can tell them apart from site responses.
 */

import {
  Agent,
  type ClientRequestArgs,
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type RequestOptions,
  type ServerResponse,
} from 'node:http';
import type { Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { connectFirst } from './connect.ts';
import {
  decideEgress,
  defaultPort,
  type EgressDecision,
  type EgressPolicy,
  socketHost,
} from './egress.ts';
import type { BlockedRequest } from './network-policy.ts';

export const PROXY_MARKER = 'x-radar-proxy';

export interface Connection {
  host: string;
  port: number;
  /** The addresses the proxy was allowed to connect to (connect.ts decides the order). */
  addresses: string[];
}

export interface FilteringProxy {
  /** `http://127.0.0.1:<port>`, for the browser's proxy setting. */
  url: string;
  blocked: BlockedRequest[];
  /** Where traffic went: each host and port with the address the proxy connected to. */
  connections(): Connection[];
  /** The latest decision for a host, to explain a failed navigation. */
  decisionFor(host: string): EgressDecision | undefined;
  close(): Promise<void>;
}

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'upgrade',
]);

export async function startFilteringProxy(policy: EgressPolicy): Promise<FilteringProxy> {
  const blocked: BlockedRequest[] = [];
  const connections = new Map<string, Connection>();
  const decisions = new Map<string, EgressDecision>();
  const sockets = new Set<Socket>();
  // Upstream connections of this visit only; destroyed, and attempts ended, with the proxy.
  const closing = new AbortController();
  const agent = new DecidedAgent(closing.signal);

  const decide = async (
    host: string,
    port: number,
    url: string,
    kind: BlockedRequest['kind'],
  ): Promise<EgressDecision> => {
    const decision = await decideEgress(policy, host, port);
    const name = host.replace(/^\[|\]$/g, '').toLowerCase();
    decisions.set(name, decision);
    if (decision.ok) {
      connections.set(`${name}:${port}`, { host: name, port, addresses: decision.addresses });
    } else if (decision.reason === 'blocked') {
      blocked.push({ url, target: decision.target, kind, address: decision.address, via: 'proxy' });
    }
    return decision;
  };

  const server = createServer();
  server.on('connection', (socket: Socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
  });

  server.on('request', (req: IncomingMessage, res: ServerResponse) => {
    void forwardHttp(req, res, decide, agent);
  });

  server.on('connect', (req: IncomingMessage, client: Socket, head: Buffer) => {
    void tunnel(req, client, head, decide);
  });

  server.on('upgrade', (req: IncomingMessage, client: Socket, head: Buffer) => {
    void upgrade(req, client, head, decide);
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;

  return {
    url: `http://127.0.0.1:${port}`,
    blocked,
    connections: () => [...connections.values()],
    decisionFor: (host) => decisions.get(host.replace(/^\[|\]$/g, '').toLowerCase()),
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        closing.abort();
        agent.destroy();
        server.close(() => resolve());
      }),
  };
}

/** Request options for `DecidedAgent`: the addresses the egress decision allowed. */
type DecidedRequest = RequestOptions & { addresses: readonly string[] };

/**
 * A keep-alive agent whose connections go only to the addresses decided for the request, tried
 * as connect.ts does. A connection is reused only for the same host, port and addresses.
 */
class DecidedAgent extends Agent {
  readonly #closing: AbortSignal;

  constructor(closing: AbortSignal) {
    super({ keepAlive: true });
    this.#closing = closing;
  }

  override getName(options?: ClientRequestArgs): string {
    return `${super.getName(options)}:${addressesOf(options).join(',')}`;
  }

  override createConnection(
    options: ClientRequestArgs,
    callback?: (err: Error | null, stream: Duplex) => void,
  ): Duplex | null | undefined {
    connectFirst(addressesOf(options), Number(options.port), { signal: this.#closing }).then(
      (socket) => callback?.(null, socket),
      (error: Error) => callback?.(error, undefined as unknown as Duplex),
    );
    return undefined;
  }
}

function addressesOf(options: ClientRequestArgs | undefined): readonly string[] {
  const addresses: unknown = (options as Partial<DecidedRequest> | undefined)?.addresses;
  return Array.isArray(addresses) ? addresses : [];
}

type Decide = (
  host: string,
  port: number,
  url: string,
  kind: BlockedRequest['kind'],
) => Promise<EgressDecision>;

function refuse(res: ServerResponse, decision: EgressDecision | 'bad-request' | 'upstream-error') {
  const reason = typeof decision === 'string' ? decision : decision.ok ? 'ok' : decision.reason;
  const status = reason === 'blocked' ? 403 : reason === 'bad-request' ? 400 : 502;
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'cache-control': 'no-store',
    connection: 'close',
    [PROXY_MARKER]: reason,
  });
  res.end(`Radar network policy: ${reason}\n`);
}

async function forwardHttp(
  req: IncomingMessage,
  res: ServerResponse,
  decide: Decide,
  agent: Agent,
) {
  let url: URL;
  try {
    url = new URL(req.url ?? '');
  } catch {
    refuse(res, 'bad-request');
    return;
  }
  if (url.protocol !== 'http:') {
    refuse(res, 'bad-request');
    return;
  }
  const port = Number(url.port || defaultPort(url.protocol));
  const decision = await decide(url.hostname, port, url.href, 'http');
  if (!decision.ok) {
    refuse(res, decision);
    req.resume();
    return;
  }
  const headers: Record<string, string | string[]> = {};
  for (const [name, value] of Object.entries(req.headers)) {
    if (value !== undefined && !HOP_BY_HOP.has(name)) headers[name] = value;
  }
  const options: DecidedRequest = {
    host: socketHost(url.hostname),
    port,
    addresses: decision.addresses,
    method: req.method,
    path: `${url.pathname}${url.search}`,
    headers,
    setHost: false,
    agent,
  };
  const upstream = httpRequest(options, (response) => {
    // The upstream response head is the site's: Node's client parser accepts status lines that
    // ServerResponse.writeHead rejects (a status below 100, control characters in the reason
    // phrase), and a throw here would end the crawler process. The reason phrase is not passed
    // on, the status must be 100-999, and anything else that fails is a refusal.
    try {
      const status = response.statusCode ?? 0;
      if (!Number.isInteger(status) || status < 100 || status > 999) {
        throw new RangeError(`invalid upstream status ${status}`);
      }
      const raw: string[] = [];
      for (let i = 0; i + 1 < response.rawHeaders.length; i += 2) {
        const name = response.rawHeaders[i] ?? '';
        if (!HOP_BY_HOP.has(name.toLowerCase())) raw.push(name, response.rawHeaders[i + 1] ?? '');
      }
      res.writeHead(status, raw);
    } catch {
      response.destroy();
      refuse(res, 'upstream-error');
      return;
    }
    response.pipe(res);
    response.on('error', () => res.destroy());
  });
  upstream.on('error', () => refuse(res, 'upstream-error'));
  res.on('close', () => upstream.destroy());
  req.pipe(upstream);
}

function splitAuthority(authority: string): { host: string; port: number } | undefined {
  const match = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(authority);
  if (!match) return undefined;
  return { host: match[1] ?? '', port: Number(match[2]) };
}

async function tunnel(req: IncomingMessage, client: Socket, head: Buffer, decide: Decide) {
  client.on('error', () => client.destroy());
  const authority = splitAuthority(req.url ?? '');
  if (!authority) {
    client.end(`HTTP/1.1 400 Bad Request\r\n${PROXY_MARKER}: bad-request\r\n\r\n`);
    return;
  }
  const decision = await decide(authority.host, authority.port, req.url ?? '', 'connect');
  if (!decision.ok) {
    const status = decision.reason === 'blocked' ? '403 Forbidden' : '502 Bad Gateway';
    client.end(`HTTP/1.1 ${status}\r\n${PROXY_MARKER}: ${decision.reason}\r\n\r\n`);
    return;
  }
  const upstream = await connectUpstream(decision.addresses, authority.port, client);
  if (!upstream) {
    if (!client.destroyed)
      client.end(`HTTP/1.1 502 Bad Gateway\r\n${PROXY_MARKER}: upstream-error\r\n\r\n`);
    return;
  }
  client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
  if (head.length > 0) upstream.write(head);
  upstream.pipe(client);
  client.pipe(upstream);
}

/**
 * A connection to one of the decided addresses, tied to the client: the attempts end when the
 * client goes away, and the client when the connection fails. Undefined if no address answered
 * or the client left first.
 */
async function connectUpstream(
  addresses: readonly string[],
  port: number,
  client: Socket,
): Promise<Socket | undefined> {
  const gone = new AbortController();
  client.on('close', () => gone.abort());
  let upstream: Socket;
  try {
    upstream = await connectFirst(addresses, port, { signal: gone.signal });
  } catch {
    return undefined;
  }
  upstream.on('error', () => client.destroy());
  client.on('close', () => upstream.destroy());
  if (client.destroyed) {
    upstream.destroy();
    return undefined;
  }
  return upstream;
}

async function upgrade(req: IncomingMessage, client: Socket, head: Buffer, decide: Decide) {
  client.on('error', () => client.destroy());
  let url: URL;
  try {
    url = new URL(req.url ?? '');
  } catch {
    client.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    return;
  }
  const port = Number(url.port || defaultPort(url.protocol === 'ws:' ? 'http:' : url.protocol));
  const decision = await decide(url.hostname, port, url.href, 'websocket');
  if (!decision.ok) {
    const status = decision.reason === 'blocked' ? '403 Forbidden' : '502 Bad Gateway';
    client.end(`HTTP/1.1 ${status}\r\n${PROXY_MARKER}: ${decision.reason}\r\n\r\n`);
    return;
  }
  const upstream = await connectUpstream(decision.addresses, port, client);
  if (!upstream) {
    client.destroy();
    return;
  }
  const lines = [`${req.method} ${url.pathname}${url.search} HTTP/1.1`];
  for (let i = 0; i + 1 < req.rawHeaders.length; i += 2) {
    const name = req.rawHeaders[i] ?? '';
    if (!name.toLowerCase().startsWith('proxy-'))
      lines.push(`${name}: ${req.rawHeaders[i + 1] ?? ''}`);
  }
  upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
  if (head.length > 0) upstream.write(head);
  upstream.pipe(client);
  client.pipe(upstream);
}
