// Records what the SDK's own env.navigator collector writes (version 1, built from main), for the
// adapters' raw-version tests (review round 1, cross-payload-path-4): the adapters read the
// W9-contract shape (version 2) and must report version 1 as a gap, not raise on it.
//
// SDK collectors read web APIs from env.global, which may be a test fake. This runs the real
// navigatorCollector over a navigator stub carrying the golden Chromium values and the five PDF
// plugins Chrome lists, so no machine or visitor value enters the fixture:
//
//   pnpm --filter @nunchi/sdk build
//   node analysis/tests/adapters/golden/capture_sdk.mjs
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..', '..', '..');
const sdk = await import(pathToFileURL(join(root, 'packages', 'sdk', 'dist', 'index.js')).href);

const payload = JSON.parse(
  readFileSync(join(here, '..', 'fixtures', 'golden', 'chromium', 'payload.json'), 'utf8'),
);
const golden = payload.signals.find((signal) => signal.id === 'env.navigator').raw;
const pdf = [
  'PDF Viewer',
  'Chrome PDF Viewer',
  'Chromium PDF Viewer',
  'Microsoft Edge PDF Viewer',
  'WebKit built-in PDF',
];
const navigator = {
  userAgent: golden.userAgent,
  appVersion: golden.appVersion,
  platform: golden.platform,
  vendor: golden.vendor,
  vendorSub: golden.vendorSub,
  product: golden.product,
  productSub: golden.productSub,
  language: golden.language,
  languages: golden.languages,
  cookieEnabled: golden.cookieEnabled,
  doNotTrack: golden.doNotTrack,
  webdriver: golden.webdriver,
  pdfViewerEnabled: true,
  plugins: pdf.map((name) => ({ name, filename: 'internal-pdf-viewer' })),
  mimeTypes: [{ type: 'application/pdf' }, { type: 'text/pdf' }],
  onLine: true,
};
const env = {
  global: { navigator },
  now: () => 0,
  isSecureContext: true,
  crossOriginIsolated: false,
  userActivation: false,
};
const record = await sdk.runCollector(sdk.navigatorCollector, {
  env,
  context: 'window',
  consentTier: 'T1',
});

const out = join(here, '..', 'fixtures', 'sdk', 'env.navigator.v1.json');
mkdirSync(dirname(out), { recursive: true });
const document = {
  source:
    'packages/sdk navigatorCollector (env.navigator version 1) built from main, run over a ' +
    'navigator stub with the golden Chromium values and the five PDF plugins Chrome lists',
  command: 'pnpm --filter @nunchi/sdk build && node analysis/tests/adapters/golden/capture_sdk.mjs',
  record,
};
writeFileSync(out, `${JSON.stringify(document, null, 1)}\n`);
console.log(`wrote ${out}`);
