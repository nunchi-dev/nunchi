import { expect, test } from '@playwright/test';
import { doubleLoads, type HostPage, ProbeServer, type Reading } from './probe-server.js';

// The probes are embedded in host pages, so the host's CSS and language must not move what they
// measure: a client reads the same intervals on every page (review rounds 1 and 2, css-probes-3
// and css-probes-r2-1).

/** A typical author reset, plus host rules that changed readings before the probes isolated them. */
const RESET = [
  // modern-normalize (abridged)
  '*,::before,::after{box-sizing:border-box}',
  'html{font-family:system-ui,sans-serif;line-height:1.15;-webkit-text-size-adjust:100%;tab-size:4}',
  'body{margin:0}',
  'button,input,optgroup,select,textarea{font-family:inherit;font-size:100%;line-height:1.15;margin:0}',
  'button,[type=button],[type=reset],[type=submit]{-webkit-appearance:button}',
  // Tailwind preflight (abridged)
  '*,::after,::before,::backdrop,::file-selector-button{margin:0;padding:0;border:0 solid}',
  'button,input,select,optgroup,textarea,::file-selector-button{font:inherit;font-feature-settings:inherit;' +
    'font-variation-settings:inherit;letter-spacing:inherit;color:inherit;border-radius:0;' +
    'background-color:transparent;opacity:1}',
  'img,svg,video,canvas,audio,iframe,embed,object{display:block;vertical-align:middle}',
  // the demo's button rule (packages/demo/src/styles.css)
  'button{font:inherit;font-weight:600;min-height:2.75rem;padding:.55rem 1rem;border:1px solid transparent;' +
    'border-radius:8px}',
  // custom upload controls hide the native file input
  'input[type="file"]{display:none}',
  '*{scrollbar-width:thin}',
  'div{max-width:100%;padding:3px}',
].join('');

let server: ProbeServer;
test.beforeAll(async () => {
  server = await ProbeServer.start();
});
test.afterAll(async () => {
  await server.close();
});

function expectValid(r: Reading) {
  expect(r.controlsLoaded, 'controls loaded').toBe(true);
  expect(r.canaryHits, 'canary loads').toEqual([]);
  expect(doubleLoads(r.measures), 'groups with two intervals').toEqual([]);
}

test('a typical CSS reset does not change the readings', async ({ page }) => {
  const bare = await server.read(page);
  expectValid(bare);
  const reset = await server.read(page, { css: RESET });
  expectValid(reset);
  expect(reset.measures).toEqual(bare.measures);
});

test('the host page language does not change the readings', async ({ page }) => {
  const bare = await server.read(page);
  for (const lang of ['ko', 'ja', 'zh-CN']) {
    const r = await server.read(page, { lang });
    expectValid(r);
    expect(r.measures, `lang=${lang}`).toEqual(bare.measures);
  }
});

test('a host that switches its language after load adds no second interval', async ({ page }) => {
  const bare = await server.read(page);
  for (const switchLang of ['ko', 'zh-CN']) {
    const r = await server.read(page, { switchLang });
    expectValid(r);
    expect(r.measures, `switch to ${switchLang}`).toEqual(bare.measures);
  }
});

// Review round 3, css-probes-3: a global ::-webkit-scrollbar rule moved measure.scrollbar in
// Chromium and WebKit (Chrome: 84-86 to 92-99 with width:4px). The scrollbar is measured in a
// srcdoc frame, which host rules do not reach. The frame must load as well when the host allows no
// frames by CSP and when the probes sit out of the viewport (the frame control checks that).
test('host scrollbar rules, a CSP without frames and a place below the fold change no reading', async ({
  page,
}) => {
  const bare = await server.read(page);
  expectValid(bare);
  const hosts: [string, HostPage][] = [
    ['::-webkit-scrollbar 4px', { css: '::-webkit-scrollbar{width:4px}' }],
    [
      '::-webkit-scrollbar 12px',
      {
        css: '::-webkit-scrollbar{width:12px;background:#ccc}::-webkit-scrollbar-thumb{background:#888}',
      },
    ],
    ['::-webkit-scrollbar none', { css: '::-webkit-scrollbar{display:none}' }],
    [
      'CSP without frames',
      {
        csp: "default-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; frame-src 'none'; child-src 'none'",
      },
    ],
    ['below the fold', { below: true }],
  ];
  for (const [name, host] of hosts) {
    const r = await server.read(page, host);
    expectValid(r);
    expect(r.measures, name).toEqual(bare.measures);
  }
});
