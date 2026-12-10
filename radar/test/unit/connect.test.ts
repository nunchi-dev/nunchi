/**
 * Connecting to the decided addresses (review finding radar-r3-2): an attempt that may still
 * succeed is never abandoned for the next address, and a failure says why.
 */

import { EventEmitter } from 'node:events';
import { type AddressInfo, createServer, type Socket } from 'node:net';
import { describe, expect, it } from 'vitest';
import {
  ATTEMPT_DELAY_MS,
  ConnectError,
  connectFirst,
  errorText,
  interleaveFamilies,
} from '../../src/connect.ts';
import { RobotsChecker } from '../../src/robots.ts';

/** How a fake address answers: connects or fails after `after` ms, or never answers. */
type Answer = { after: number; outcome: 'connect' | Error } | 'never';

class FakeSocket extends EventEmitter {
  destroyed = false;
  destroy(): this {
    this.destroyed = true;
    return this;
  }
}

/** A network where each address answers as told, recording when each attempt started. */
function network(answers: Record<string, Answer>) {
  const started = Date.now();
  const attempts: { address: string; at: number; socket: FakeSocket }[] = [];
  const open = (address: string): Socket => {
    const socket = new FakeSocket();
    attempts.push({ address, at: Date.now() - started, socket });
    const answer = answers[address] ?? 'never';
    if (answer !== 'never') {
      setTimeout(() => {
        if (socket.destroyed) return;
        if (answer.outcome === 'connect') socket.emit('connect');
        else socket.emit('error', answer.outcome);
      }, answer.after);
    }
    return socket as unknown as Socket;
  };
  return { open, attempts, elapsed: () => Date.now() - started };
}

function failure(code: string, address: string, port = 443): Error {
  return Object.assign(new Error(`connect ${code} ${address}:${port}`), { code });
}

describe('connectFirst', () => {
  it('keeps a slow attempt running when the next address fails at once', async () => {
    // The reviewer's case: no IPv6 route, a server that answers on IPv4 after 400 ms.
    const net = network({
      '192.0.2.1': { after: 400, outcome: 'connect' },
      '2001:db8::1': { after: 1, outcome: failure('ENETUNREACH', '2001:db8::1') },
    });
    const socket = await connectFirst(['192.0.2.1', '2001:db8::1'], 443, { open: net.open });
    expect(net.attempts.map((a) => a.address)).toEqual(['192.0.2.1', '2001:db8::1']);
    expect(socket).toBe(net.attempts[0]?.socket);
    expect((socket as unknown as FakeSocket).destroyed).toBe(false);
    expect(net.elapsed()).toBeGreaterThanOrEqual(390);
    // The second address was tried alongside the first, not instead of it.
    expect(net.attempts[1]?.at).toBeGreaterThanOrEqual(ATTEMPT_DELAY_MS - 10);
  });

  it('tries the next address alongside one that does not answer', async () => {
    const net = network({ '192.0.2.1': 'never', '192.0.2.2': { after: 5, outcome: 'connect' } });
    const socket = await connectFirst(['192.0.2.1', '192.0.2.2'], 80, { open: net.open });
    expect(socket).toBe(net.attempts[1]?.socket);
    expect(net.attempts[1]?.at).toBeGreaterThanOrEqual(ATTEMPT_DELAY_MS - 10);
    // The attempt that lost is ended.
    expect(net.attempts[0]?.socket.destroyed).toBe(true);
  });

  it('moves to the next address at once after a failure', async () => {
    const net = network({
      '192.0.2.1': { after: 5, outcome: failure('ECONNREFUSED', '192.0.2.1') },
      '192.0.2.2': { after: 5, outcome: 'connect' },
    });
    const socket = await connectFirst(['192.0.2.1', '192.0.2.2'], 80, { open: net.open });
    expect(socket).toBe(net.attempts[1]?.socket);
    expect(net.attempts[1]?.at).toBeLessThan(ATTEMPT_DELAY_MS - 50);
  });

  it("fails only when every attempt failed, with each attempt's error in the message", async () => {
    const net = network({
      '192.0.2.1': { after: 300, outcome: failure('ETIMEDOUT', '192.0.2.1') },
      '2001:db8::1': { after: 1, outcome: failure('ENETUNREACH', '2001:db8::1') },
    });
    const started = Date.now();
    const error = await connectFirst(['192.0.2.1', '2001:db8::1'], 443, { open: net.open }).then(
      () => undefined,
      (reason: unknown) => reason,
    );
    expect(Date.now() - started).toBeGreaterThanOrEqual(290);
    expect(error).toBeInstanceOf(ConnectError);
    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors).toHaveLength(2);
    expect((error as Error).message).toBe(
      'no address answered on port 443: connect ENETUNREACH 2001:db8::1:443; ' +
        'connect ETIMEDOUT 192.0.2.1:443',
    );
  });

  it('ends every attempt when the caller gives up', async () => {
    const net = network({ '192.0.2.1': 'never', '192.0.2.2': 'never' });
    const abort = new AbortController();
    setTimeout(() => abort.abort(new Error('timeout after 300 ms')), 300);
    await expect(
      connectFirst(['192.0.2.1', '192.0.2.2'], 80, { open: net.open, signal: abort.signal }),
    ).rejects.toThrow('timeout after 300 ms');
    expect(net.attempts).toHaveLength(2);
    expect(net.attempts.every((a) => a.socket.destroyed)).toBe(true);
  });

  it('alternates address families, starting with the first address', () => {
    expect(interleaveFamilies(['192.0.2.1', '192.0.2.2', '2001:db8::1', '2001:db8::2'])).toEqual([
      '192.0.2.1',
      '2001:db8::1',
      '192.0.2.2',
      '2001:db8::2',
    ]);
    expect(interleaveFamilies(['2001:db8::1', '192.0.2.1', '192.0.2.2'])).toEqual([
      '2001:db8::1',
      '192.0.2.1',
      '192.0.2.2',
    ]);
  });

  it("spells out Node's AggregateError, which has no message", () => {
    const node = new AggregateError([
      failure('ETIMEDOUT', '192.0.2.1'),
      failure('ENETUNREACH', '2001:db8::1'),
    ]);
    expect(node.message).toBe('');
    expect(errorText(node)).toBe(
      'connect ETIMEDOUT 192.0.2.1:443; connect ENETUNREACH 2001:db8::1:443',
    );
  });

  it('records why robots.txt could not be fetched (loopback only)', async () => {
    // A port nobody listens on, on both loopback addresses.
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    const robots = new RobotsChecker({
      policy: { resolve: async () => ['127.0.0.1', '::1'], allowLocal: () => true },
      agent: 'NunchiRadar',
      userAgent: 'NunchiRadar/test',
      timeoutMs: 2000,
    });
    const decision = await robots.check(`http://closed.test:${port}/`);
    expect(decision).toMatchObject({ allowed: false, reason: 'unreachable' });
    expect(decision.error).toMatch(
      new RegExp(
        `^no address answered on port ${port}: connect ECONNREFUSED 127\\.0\\.0\\.1:${port}; `,
      ),
    );
  });
});
