// Records what W2's render.webgl-params and render.webgl-image collectors write in a browser that
// has the WebGL interface but creates no context (headless Firefox on Linux without GL,
// webgl.disabled, Chromium's --disable-3d-apis): both succeed with contextType null, and every
// image variant carries the error and no image. The adapters must read them as the libraries and
// the models do in such a browser (reviews sdk-render-r3-1 and adapters-w9-5).
//
// SDK collectors read web APIs from env.global, which may be a test fake. This runs the real
// collectors over a stub whose canvas gives no context, so no machine or visitor value enters the
// fixtures. The arguments are the SDK's dist directory (default: this checkout's) and the commit
// it was built from; until W2's collectors reach main, build the SDK from W2's branch:
//
//   pnpm --filter @nunchi/sdk build
//   node analysis/tests/adapters/golden/capture_sdk_webgl.mjs [<sdk>/dist [<commit>]]
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..', '..', '..');
const dist = resolve(process.argv[2] ?? join(root, 'packages', 'sdk', 'dist'));
const commit = process.argv[3];
const built = commit ? `W2's branch (nunchi-dev/nunchi#29 at ${commit})` : 'this checkout';
const sdk = await import(pathToFileURL(join(dist, 'index.js')).href);

/** A canvas element without GL: getContext returns null for every type, as in such a browser. */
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

for (const [name, id] of [
  ['webglParamsCollector', 'render.webgl-params'],
  ['webglImageCollector', 'render.webgl-image'],
]) {
  const collector = sdk[name];
  if (collector === undefined) throw new Error(`${dist} has no ${id} collector`);
  const record = await sdk.runCollector(collector, { env, context: 'window', consentTier: 'T1' });
  const out = join(here, '..', 'fixtures', 'sdk', `${id}.no-context.json`);
  mkdirSync(dirname(out), { recursive: true });
  const document = {
    source:
      `packages/sdk ${name} (${id} version ${collector.version}) built from ${built}, ` +
      'run over a stub whose canvas gives no WebGL context',
    command:
      'pnpm --filter @nunchi/sdk build && ' +
      'node analysis/tests/adapters/golden/capture_sdk_webgl.mjs <sdk>/dist <commit>',
    record,
  };
  writeFileSync(out, `${JSON.stringify(document, null, 1)}\n`);
  console.log(`wrote ${out}`);
}
