#!/usr/bin/env node
// The stack of the live browser tests, on this machine only: the real capture server, built from
// server/, and the built demo on an origin of its own. Both speak HTTPS on localhost with a
// certificate made for the run; two ports of localhost are one site, so the session cookie
// (SameSite=Lax) travels between them.
//
//   node test/browser/stack.mjs        (Playwright starts it: playwright.config.ts)
//
// It needs Go, which makes the certificate too (crypto/tls/generate_cert.go of its source tree),
// and uv, for the tests that start the analysis worker (chain.ts).

import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:https';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { ADMIN, API, BUILT, DEMO, PROBE_ZONE, SAME_ORIGIN_FILES, WORK } from './addresses.mjs';
import { analysisPython } from './analysis.mjs';

const packageDir = fileURLToPath(new URL('../../', import.meta.url));
const serverDir = fileURLToPath(new URL('../../../../server/', import.meta.url));
rmSync(WORK, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
mkdirSync(WORK);
const run = (command, args, cwd) =>
  execFileSync(command, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' });

const certificate = join(
  run('go', ['env', 'GOROOT'], WORK).trim(),
  'src/crypto/tls/generate_cert.go',
);
run('go', ['run', certificate, '--host=localhost', '--ecdsa-curve=P256'], WORK);

run('go', ['build', '-o', BUILT.server, './cmd/nunchi-server'], serverDir);
// The tests of the whole chain need it (chain.ts), and do not wait for it to be installed.
analysisPython();

/** Builds the demo for an API base. */
async function demo(outDir, apiBase) {
  process.env.NUNCHI_DEMO_API_BASE = apiBase;
  process.env.NUNCHI_DEMO_PROBE_ZONE = PROBE_ZONE;
  await build({
    root: packageDir,
    logLevel: 'error',
    build: { outDir, emptyOutDir: true, sourcemap: false },
  });
  return outDir;
}

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};

/** Serves a directory at an origin. */
function serve(directory, origin) {
  const options = { cert: readFileSync(BUILT.cert), key: readFileSync(BUILT.key) };
  createServer(options, (request, response) => {
    const { pathname } = new URL(request.url ?? '/', origin);
    const file = normalize(
      join(directory, pathname.endsWith('/') ? `${pathname}index.html` : pathname),
    );
    try {
      if (!file.startsWith(directory + sep)) throw new Error('outside the build');
      const body = readFileSync(file);
      response.writeHead(200, {
        'content-type': TYPES[extname(file)] ?? 'application/octet-stream',
        'cache-control': 'no-store',
        // The SDK's sandboxed frame has an opaque origin: its script needs this (README.md).
        'access-control-allow-origin': '*',
      });
      response.end(body);
    } catch {
      response.writeHead(404).end();
    }
  }).listen(Number(new URL(origin).port), 'localhost');
}

const crossOrigin = await demo(join(WORK, 'cross-origin'), API);
const sameOrigin = await demo(BUILT.page, '/');

const server = spawn(
  BUILT.server,
  [
    ...['-listen', new URL(API).host],
    ...['-admin-listen', new URL(ADMIN).host],
    ...['-tls-cert', BUILT.cert, '-tls-key', BUILT.key],
    ...['-data', join(WORK, 'data')],
    ...['-allowed-origins', `${DEMO},${API}`],
    ...['-syn-capture', 'off', '-log-level', 'warn'],
  ],
  { stdio: ['ignore', 'inherit', 'inherit'] },
);

function stop(status) {
  server.removeAllListeners('exit');
  server.kill();
  try {
    rmSync(WORK, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch {
    // Something still holds a file of it open: it is in the system's temporary directory.
  }
  process.exit(status);
}
server.on('exit', (code) => {
  console.error(`nunchi-server ended (${code})`);
  stop(1);
});
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => stop(0));

// Until the capture server is ready, the page is not served: Playwright waits for the page. Its
// admin listener answers before it is, with 503 "starting" (docs/specs/server-api.md).
for (let tries = 0; ; tries++) {
  const answer = await fetch(`${ADMIN}/admin/v1/bundles`).catch((error) => error);
  if (answer instanceof Response) {
    await answer.arrayBuffer();
    if (answer.ok) break;
  }
  if (tries === 100) {
    throw answer instanceof Response
      ? new Error(`the capture server answers ${answer.status}`)
      : answer;
  }
  await new Promise((resolve) => setTimeout(resolve, 100));
}
serve(sameOrigin, SAME_ORIGIN_FILES);
serve(crossOrigin, DEMO);
