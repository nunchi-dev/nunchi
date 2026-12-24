// Builds the dashboard for a server's statistics as they are now: takes a snapshot of the
// operator endpoints (snapshot.mjs), builds with NUNCHI_REPORT_SNAPSHOT_URL pointing at it, runs
// the post-build check and writes the snapshot into dist/. The result is static files that read
// nothing but themselves; host them where only operators can read them.
//
//   NUNCHI_ADMIN_URL=http://127.0.0.1:9443 [NUNCHI_STATS_TOKEN=… | NUNCHI_ADMIN_TOKEN=…] \
//     pnpm --filter @nunchi/report-ui build:snapshot [--with-anomalies] [--max-anomalies N]
//
// NUNCHI_ADMIN_* and NUNCHI_STATS_TOKEN may come from the package's .env files too. A NUNCHI_REPORT_API_BASE there (as
// the dev server uses it) is ignored for this build; one in the process environment is refused.

import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { snapshotEnv, snapshotOptions, summary, takeSnapshot, writeSnapshot } from './snapshot.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const FILE = 'snapshot.json';

try {
  if (process.env.NUNCHI_REPORT_API_BASE?.trim())
    throw new Error('unset NUNCHI_REPORT_API_BASE: a snapshot build reads no API');
  const env = await snapshotEnv();
  const { out, options } = snapshotOptions(process.argv.slice(2), env);
  if (out) throw new Error('build:snapshot writes dist/snapshot.json; use snapshot.mjs for --out');
  if (env.NUNCHI_REPORT_API_BASE?.trim())
    console.log('build:snapshot: ignoring NUNCHI_REPORT_API_BASE from the .env files');
  // The process environment wins over .env files in Vite, so this empty value switches the API off.
  process.env.NUNCHI_REPORT_API_BASE = '';
  // First, so that a server that does not answer stops the build before it starts.
  const snapshot = await takeSnapshot(options);
  process.env.NUNCHI_REPORT_SNAPSHOT_URL = FILE;
  const { build } = await import('vite');
  await build({ root, configFile: `${root}vite.config.ts`, logLevel: 'warn' });
  const checked = spawnSync(process.execPath, [`${root}scripts/check-dist.mjs`], {
    stdio: 'inherit',
  });
  if (checked.status !== 0) process.exit(checked.status ?? 1);
  writeSnapshot(`${root}dist/${FILE}`, snapshot);
  console.log(`build:snapshot: ${summary(snapshot)} -> dist/${FILE}`);
} catch (error) {
  console.error(`build:snapshot: ${error.message}`);
  process.exit(1);
}
