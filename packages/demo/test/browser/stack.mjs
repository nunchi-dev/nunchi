#!/usr/bin/env node
// The stack of the live browser tests, on this machine only: the real capture server, built from
// server/, and the built demo on an origin of its own. Both speak HTTPS on localhost with a
// certificate made for the run; two ports of localhost are one site, so the session cookie
// (SameSite=Lax) travels between them.
//
//   node test/browser/stack.mjs        (Playwright starts it: playwright.config.ts)
//
// It needs Go, which makes the certificate too (crypto/tls/generate_cert.go of its source tree).

import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { ADMIN, API, DEMO, PROBE_ZONE, SAME_ORIGIN_FILES } from './addresses.mjs';

const packageDir = fileURLToPath(new URL('../../', import.meta.url));
const serverDir = fileURLToPath(new URL('../../../../server/', import.meta.url));
// One directory for all runs, emptied by the next one: a run that is killed cleans nothing up.
const work = join(tmpdir(), `nunchi-demo-live-${new URL(DEMO).port}`);
rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
mkdirSync(work);
const run = (command, args, cwd) =>
  execFileSync(command, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' });

const certificate = join(
  run('go', ['env', 'GOROOT'], work).trim(),
  'src/crypto/tls/generate_cert.go',
);
run('go', ['run', certificate, '--host=localhost', '--ecdsa-curve=P256'], work);
const [cert, key] = [join(work, 'cert.pem'), join(work, 'key.pem')];

const binary = join(work, process.platform === 'win32' ? 'nunchi-server.exe' : 'nunchi-server');
run('go', ['build', '-o', binary, './cmd/nunchi-server'], serverDir);

/** Builds the demo for an API base. */
async function demo(name, apiBase) {
  const outDir = join(work, name);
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
  const options = { cert: readFileSync(cert), key: readFileSync(key) };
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

const crossOrigin = await demo('cross-origin', API);
const sameOrigin = await demo('same-origin', '/');

const server = spawn(
  binary,
  [
    ...['-listen', new URL(API).host],
    ...['-admin-listen', new URL(ADMIN).host],
    ...['-tls-cert', cert, '-tls-key', key],
    ...['-data', join(work, 'data')],
    ...['-allowed-origins', `${DEMO},${API}`],
    ...['-syn-capture', 'off', '-log-level', 'warn'],
  ],
  { stdio: ['ignore', 'inherit', 'inherit'] },
);

function stop(status) {
  server.removeAllListeners('exit');
  server.kill();
  try {
    rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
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

// Until the capture server answers, the page is not served: Playwright waits for the page.
for (let tries = 0; ; tries++) {
  try {
    await fetch(`${ADMIN}/admin/v1/bundles`);
    break;
  } catch (error) {
    if (tries === 100) throw error;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
serve(sameOrigin, SAME_ORIGIN_FILES);
serve(crossOrigin, DEMO);
