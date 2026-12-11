// Where the live browser tests run, all of it on this machine (stack.mjs).

import { tmpdir } from 'node:os';
import { join } from 'node:path';

const from = Number(process.env.NUNCHI_TEST_PORT ?? 4327);

/** The page's origin. */
export const DEMO = `https://localhost:${from}`;
/** The capture server's origin. */
export const API = `https://localhost:${from + 1}`;
/** The capture server's admin listener, where a test hands in an analysis. */
export const ADMIN = `http://localhost:${from + 2}`;
/**
 * The files of a page that has its API on its own origin. The test answers with them for the
 * capture server's origin, which serves only the API.
 */
export const SAME_ORIGIN_FILES = `https://localhost:${from + 3}`;
/**
 * The zone of the resolver probe, with the port that browsers reach it on, as the page is built
 * for it. No test looks a name of it up: it answers the requests itself.
 */
export const PROBE_ZONE = 'probe.localhost:8443';

/**
 * The addresses of a capture server of one test's own (chain.ts). Tests that run at the same time
 * have different slots.
 * @param {number} slot
 */
export function chainAddresses(slot) {
  const first = from + 10 * (slot + 1);
  return {
    origin: `https://localhost:${first}`,
    admin: `http://127.0.0.1:${first + 1}`,
    stun: [`127.0.0.1:${first + 2}`, `127.0.0.1:${first + 3}`],
  };
}

/** One directory for all runs, emptied by the next one: a run that is killed cleans nothing up. */
export const WORK = join(tmpdir(), `nunchi-demo-live-${from}`);
/** What stack.mjs builds there. */
export const BUILT = {
  server: join(WORK, process.platform === 'win32' ? 'nunchi-server.exe' : 'nunchi-server'),
  cert: join(WORK, 'cert.pem'),
  key: join(WORK, 'key.pem'),
  /** The page that has its API on its own origin. */
  page: join(WORK, 'same-origin'),
};
