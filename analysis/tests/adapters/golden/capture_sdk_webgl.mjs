// Records what W2's render.webgl-image collector writes in a browser that has the WebGL interface
// but creates no context (headless Firefox on Linux without GL, webgl.disabled, Chromium's
// --disable-3d-apis): ok, contextType null, and every variant with the error and no image. The
// adapters must read it as the libraries do in such a browser (review sdk-render-r3-1).
//
// SDK collectors read web APIs from env.global, which may be a test fake. This runs the real
// collector over a stub whose canvas gives no context, so no machine or visitor value enters the
// fixture. The argument is the SDK's dist directory (default: this checkout's); until W2's
// collector reaches main, build the SDK from W2's branch and pass its dist:
//
//   pnpm --filter @nunchi/sdk build
//   node analysis/tests/adapters/golden/capture_sdk_webgl.mjs [<sdk>/dist]
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..', '..', '..');
const dist = resolve(process.argv[2] ?? join(root, 'packages', 'sdk', 'dist'));
const sdk = await import(pathToFileURL(join(dist, 'index.js')).href);
if (sdk.webglImageCollector === undefined) {
  throw new Error(`${dist} has no render.webgl-image collector`);
}

/** A canvas element without GL: getContext('webgl') returns null, as in such a browser. */
const canvas = () => ({ width: 300, height: 150, getContext: () => null });
const env = {
  global: {
    WebGLRenderingContext: class WebGLRenderingContext {},
    document: { createElement: () => canvas() },
  },
  now: () => 0,
  isSecureContext: true,
  crossOriginIsolated: false,
  userActivation: false,
};
const record = await sdk.runCollector(sdk.webglImageCollector, {
  env,
  context: 'window',
  consentTier: 'T1',
});

const out = join(here, '..', 'fixtures', 'sdk', 'render.webgl-image.no-context.json');
mkdirSync(dirname(out), { recursive: true });
const document = {
  source:
    "packages/sdk webglImageCollector (render.webgl-image version 1) built from W2's branch " +
    '(nunchi-dev/nunchi#29 at 978274e), run over a stub whose canvas gives no WebGL context',
  command:
    'pnpm --filter @nunchi/sdk build && ' +
    'node analysis/tests/adapters/golden/capture_sdk_webgl.mjs <sdk>/dist',
  record,
};
writeFileSync(out, `${JSON.stringify(document, null, 1)}\n`);
console.log(`wrote ${out}`);
