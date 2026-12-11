// Where the live browser tests run, all of it on this machine (stack.mjs).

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
