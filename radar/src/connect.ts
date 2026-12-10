/**
 * Connections to the addresses an egress decision allows (review finding radar-r3-2).
 *
 * A host often has several addresses, of both families. Node's own fallback (`autoSelectFamily`)
 * gives every attempt but the last 250 ms and then closes it, so on a machine without an IPv6
 * route a server that takes longer than that to answer on IPv4 was reported unreachable as soon
 * as the IPv6 attempt failed. Here an attempt is never abandoned while it may still succeed: the
 * next address is tried alongside it once it fails or has not connected within
 * `ATTEMPT_DELAY_MS` (Happy Eyeballs, RFC 8305), the first connection wins, and the caller's own
 * deadline ends the others.
 */

import { connect, isIP, type Socket } from 'node:net';

/** RFC 8305's recommended connection attempt delay. */
export const ATTEMPT_DELAY_MS = 250;

export interface ConnectOptions {
  /** Ends every attempt still running: the caller's deadline, or its client going away. */
  signal?: AbortSignal;
  attemptDelayMs?: number;
  /** Opens one attempt; replaced in tests. */
  open?: (address: string, port: number) => Socket;
}

/** No address answered. Unlike Node's AggregateError, the message says why for each attempt. */
export class ConnectError extends AggregateError {
  constructor(port: number, failures: readonly Error[]) {
    super(
      failures,
      failures.length === 0
        ? `no address to connect to on port ${port}`
        : `no address answered on port ${port}: ${failures.map(errorText).join('; ')}`,
    );
    this.name = 'ConnectError';
  }
}

/** An error's message; for an AggregateError without one (Node's), its errors' messages. */
export function errorText(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  if (error.message) return error.message;
  if (error instanceof AggregateError && error.errors.length > 0) {
    return error.errors.map(errorText).join('; ');
  }
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : error.name;
}

/** The addresses with their families alternating, starting with the first one's (RFC 8305). */
export function interleaveFamilies(addresses: readonly string[]): string[] {
  const first = isIP(addresses[0] ?? '');
  const same = addresses.filter((address) => isIP(address) === first);
  const other = addresses.filter((address) => isIP(address) !== first);
  const order: string[] = [];
  for (let i = 0; i < Math.max(same.length, other.length); i++) {
    const a = same[i];
    const b = other[i];
    if (a !== undefined) order.push(a);
    if (b !== undefined) order.push(b);
  }
  return order;
}

/**
 * A TCP connection to the first of `addresses` that answers on `port`. The caller attaches its
 * own error handler as soon as the promise resolves.
 */
export function connectFirst(
  addresses: readonly string[],
  port: number,
  options: ConnectOptions = {},
): Promise<Socket> {
  const delay = options.attemptDelayMs ?? ATTEMPT_DELAY_MS;
  const open = options.open ?? ((host: string, to: number) => connect({ host, port: to }));
  const order = interleaveFamilies(addresses.map((address) => address.replace(/^\[|\]$/g, '')));
  const signal = options.signal;
  return new Promise<Socket>((resolve, reject) => {
    const running = new Set<Socket>();
    const failures: Error[] = [];
    let next = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;

    const settle = (winner: Socket | undefined, error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      for (const socket of running) if (socket !== winner) socket.destroy();
      running.clear();
      if (winner) resolve(winner);
      else reject(error);
    };
    const onAbort = () => {
      const reason: unknown = signal?.reason;
      settle(undefined, reason instanceof Error ? reason : new Error('connection attempt aborted'));
    };
    const fail = (error: Error) => {
      failures.push(error);
      if (settled) return;
      if (next < order.length) start();
      else if (running.size === 0) settle(undefined, new ConnectError(port, failures));
    };
    const start = (): void => {
      clearTimeout(timer);
      timer = undefined;
      const address = order[next++];
      if (address === undefined) return;
      let socket: Socket;
      try {
        socket = open(address, port);
      } catch (error) {
        fail(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      running.add(socket);
      const onError = (error: Error) => {
        if (!running.delete(socket)) return;
        socket.destroy();
        fail(error);
      };
      socket.on('error', onError);
      socket.once('connect', () => {
        socket.off('error', onError);
        settle(socket);
      });
      if (next < order.length) timer = setTimeout(start, delay);
    };

    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    if (order.length === 0) settle(undefined, new ConnectError(port, []));
    else start();
  });
}
