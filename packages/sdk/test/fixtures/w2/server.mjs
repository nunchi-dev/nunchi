// Static server for the W2 browser tests: serves the SDK build (dist/) and these fixtures on one
// port for both http://localhost and http://127.0.0.1, which browsers treat as two sites (the
// cross-site canvas probe needs that). Test-only; never part of the SDK.
import { createReadStream, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const port = Number(process.env.W2_PORT ?? 47320);
const allowed = ['/dist/', '/test/fixtures/w2/'];
const types = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.map': 'application/json',
};

const server = createServer((request, response) => {
  const path = decodeURIComponent(new URL(request.url ?? '/', 'http://localhost').pathname);
  const file = resolve(root, `.${path}`);
  if (!allowed.some((prefix) => path.startsWith(prefix)) || !file.startsWith(root + sep)) {
    response.writeHead(404).end();
    return;
  }
  try {
    if (!statSync(file).isFile()) throw new Error('not a file');
  } catch {
    response.writeHead(404).end();
    return;
  }
  response.writeHead(200, {
    'content-type': types[extname(file)] ?? 'application/octet-stream',
    'cache-control': 'no-store',
  });
  createReadStream(file).pipe(response);
});

server.listen(port, '::', () => {
  console.log(`W2 fixtures on http://localhost:${port} and http://127.0.0.1:${port}`);
});
