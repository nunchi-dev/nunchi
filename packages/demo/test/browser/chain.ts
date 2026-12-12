import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { BUILT, chainAddresses, WORK } from './addresses.mjs';
import { analysisPython } from './analysis.mjs';

// The whole chain, as deploy/docker-compose.yml runs it: a capture server that serves the page and
// runs its probes, and the analysis worker that reads the server's admin listener. Each test starts
// both for itself: a dataset that another test fills would change what its reports say.

const catalog = fileURLToPath(
  new URL('../../../css-probes/generated/nunchi-css.v1.json', import.meta.url),
);

/** Starts a program, and keeps what it logs. */
function start(name: string, command: string, args: readonly string[]) {
  const child = spawn(command, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  const ended = once(child, 'exit');
  const log: string[] = [];
  child.stderr.setEncoding('utf8').on('data', (text) => log.push(text));
  return {
    log: () => log.join(''),
    async until(ready: () => boolean | Promise<boolean>) {
      for (const began = Date.now(); Date.now() - began < 60_000; await sleep(50)) {
        if (child.exitCode !== null) break;
        if (await ready()) return;
      }
      throw new Error(`${name} did not start:\n${log.join('')}`);
    },
    async stop() {
      child.kill();
      await ended;
    },
  };
}

export interface Chain {
  /** The origin of the page and of its API. */
  readonly origin: string;
  /** What the two logged that they should not have to. */
  trouble(): string[];
  stop(): Promise<void>;
}

/** Starts the chain. Those of tests that run at the same time need different slots. */
export async function startChain(slot: number): Promise<Chain> {
  const { origin, admin, stun } = chainAddresses(slot);
  const directory = await mkdtemp(join(WORK, 'chain-'));
  const server = start('nunchi-server', BUILT.server, [
    ...['-listen', new URL(origin).host, '-tls-cert', BUILT.cert, '-tls-key', BUILT.key],
    ...['-admin-listen', new URL(admin).host, '-data', join(directory, 'data')],
    ...['-site', BUILT.page, '-allowed-origins', origin],
    ...['-css-catalog', catalog, '-stun-listen', stun.join(',')],
    ...['-syn-capture', 'off', '-log-level', 'warn'],
  ]);
  const running = [server];
  const stop = async () => {
    for (const program of running.reverse()) await program.stop();
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  };
  try {
    await server.until(async () => {
      const answer = await fetch(`${admin}/admin/v1/bundles`).catch(() => null);
      await answer?.arrayBuffer();
      return answer?.ok === true;
    });
    const worker = start('the analysis worker', analysisPython(), [
      ...['-m', 'nunchi_analysis.worker', '--admin-url', admin],
      ...['--state-dir', join(directory, 'state'), '--work-dir', join(directory, 'work')],
    ]);
    running.push(worker);
    await worker.until(() => worker.log().includes('analysing the bundles'));
    const lines = (log: string, pattern: RegExp) =>
      log.split('\n').filter((line) => pattern.test(line));
    return {
      origin,
      trouble: () => [
        ...lines(server.log(), /"level":"ERROR"/),
        ...lines(worker.log(), / (WARNING|ERROR) /),
      ],
      stop,
    };
  } catch (error) {
    await stop();
    throw error;
  }
}
