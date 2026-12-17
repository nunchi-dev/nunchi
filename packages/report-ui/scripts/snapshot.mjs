// Saves what a server's operator endpoints answer, GET /v1/stats and every page of
// GET /v1/anomalies (docs/specs/demo-api.md), as one static file that the dashboard can read
// (NUNCHI_REPORT_SNAPSHOT_URL). The endpoints live on the server's admin listener, which answers
// only this machine (or a client with its certificate or token); the snapshot carries their
// answers to a page that cannot reach the listener itself.
//
//   NUNCHI_ADMIN_URL=http://127.0.0.1:9443 [NUNCHI_ADMIN_TOKEN=…] \
//     node scripts/snapshot.mjs --out snapshot.json [--no-anomalies] [--max-anomalies 10000]
//
// The answers are checked against schemas/report-stats.schema.json before anything is written.
// Anomalies carry pseudonymous session ids and network prefixes: keep a snapshot that holds them
// where only operators can read it, or leave them out with --no-anomalies.

import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';

const SCHEMA = 'urn:nunchi:schema:report-stats:1';
const PAGE_LIMIT = 100;
export const DEFAULT_MAX_ANOMALIES = 10_000;

const ajv = new Ajv2020({ allErrors: true, strict: true, allowUnionTypes: true });
addFormats(ajv);
ajv.addSchema(
  JSON.parse(
    readFileSync(new URL('../src/data/report-stats.schema.json', import.meta.url), 'utf8'),
  ),
);

function check(ref, value, what) {
  const validate = ajv.getSchema(ref);
  if (!validate(value)) {
    const errors = ajv.errorsText(validate.errors, { dataVar: what });
    throw new Error(`the server's ${what} does not follow the report-stats schema: ${errors}`);
  }
}

/**
 * Reads the operator endpoints and returns the snapshot document (snapshotVersion 1).
 *
 * @param {{ adminUrl: string, token?: string, anomalies?: boolean, maxAnomalies?: number,
 *   fetchImpl?: typeof fetch, now?: () => Date }} options
 */
export async function takeSnapshot({
  adminUrl,
  token,
  anomalies = true,
  maxAnomalies = DEFAULT_MAX_ANOMALIES,
  fetchImpl = fetch,
  now = () => new Date(),
}) {
  if (!adminUrl)
    throw new Error('set NUNCHI_ADMIN_URL to the admin listener, e.g. http://127.0.0.1:9443');
  const base = new URL(adminUrl);
  if (base.protocol !== 'http:' && base.protocol !== 'https:')
    throw new Error(`NUNCHI_ADMIN_URL must be an http(s) URL, got ${adminUrl}`);
  const headers = {
    accept: 'application/json',
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  };
  const get = async (path) => {
    const response = await fetchImpl(new URL(path, base.origin), { headers });
    let problem = null;
    if (
      !response.ok &&
      /^application\/problem\+json\b/i.test(response.headers.get('content-type') ?? '')
    )
      problem = await response.json().catch(() => null);
    return { response, problem };
  };
  const fail = (path, { response, problem }) =>
    new Error(
      `GET ${path}: ${response.status}${problem?.code ? ` ${problem.code}` : ''}` +
        (response.status === 401 ? " (set NUNCHI_ADMIN_TOKEN to the server's admin token)" : ''),
    );

  const takenAt = now().toISOString();
  let stats = null;
  const answer = await get('/v1/stats');
  if (answer.response.ok) {
    stats = await answer.response.json();
    check(SCHEMA, stats, 'statistics');
  } else if (!(answer.response.status === 404 && answer.problem?.code === 'no-stats')) {
    throw fail('/v1/stats', answer);
  }

  let list = null;
  if (anomalies) {
    const items = [];
    let cursor = null;
    let truncated = false;
    do {
      const path = `/v1/anomalies?limit=${PAGE_LIMIT}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
      const page = await get(path);
      if (!page.response.ok) throw fail(path, page);
      const body = await page.response.json();
      check(`${SCHEMA}#/$defs/anomalyPage`, body, 'anomaly page');
      for (const item of body.items) {
        if (items.length === maxAnomalies) {
          truncated = true;
          break;
        }
        items.push(item);
      }
      cursor = body.next;
      if (items.length === maxAnomalies && cursor) truncated = true;
    } while (cursor && !truncated);
    list = { items, truncated };
  }
  return { snapshotVersion: 1, takenAt, stats, anomalies: list };
}

export function writeSnapshot(path, snapshot) {
  writeFileSync(path, `${JSON.stringify(snapshot)}\n`, 'utf8');
}

/** Command-line options shared with build-snapshot.mjs. */
export function snapshotOptions(args) {
  const { values } = parseArgs({
    args,
    options: {
      out: { type: 'string' },
      'no-anomalies': { type: 'boolean', default: false },
      'max-anomalies': { type: 'string', default: String(DEFAULT_MAX_ANOMALIES) },
    },
  });
  const maxAnomalies = Number(values['max-anomalies']);
  if (!Number.isInteger(maxAnomalies) || maxAnomalies < 1)
    throw new Error(`--max-anomalies must be a positive integer, got ${values['max-anomalies']}`);
  return {
    out: values.out,
    options: {
      adminUrl: process.env.NUNCHI_ADMIN_URL ?? '',
      token: process.env.NUNCHI_ADMIN_TOKEN?.trim() || undefined,
      anomalies: !values['no-anomalies'],
      maxAnomalies,
    },
  };
}

export function summary(snapshot) {
  const stats = snapshot.stats
    ? `statistics for ${snapshot.stats.window.from} to ${snapshot.stats.window.to}`
    : 'no statistics yet (no-stats)';
  const anomalies = snapshot.anomalies
    ? `${snapshot.anomalies.items.length} anomalies${snapshot.anomalies.truncated ? ' (truncated)' : ''}`
    : 'no anomalies (left out)';
  return `${stats}, ${anomalies}`;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { out, options } = snapshotOptions(process.argv.slice(2));
    if (!out) throw new Error('--out FILE is required');
    const snapshot = await takeSnapshot(options);
    writeSnapshot(out, snapshot);
    console.log(`snapshot: ${summary(snapshot)} -> ${out}`);
  } catch (error) {
    console.error(`snapshot: ${error.message}`);
    process.exit(1);
  }
}
