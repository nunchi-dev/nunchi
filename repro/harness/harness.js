// Test page for the pinned-browser runner (repro/python, nunchi_repro.runner.driver).
//
// The runner serves this page, the SDK build under test (/sdk/) and vendored probe scripts
// (/vendor/) from a loopback server and calls the functions below through Playwright. Results are
// plain JSON values; the runner turns them into collect payloads, bundles and golden fixtures.

const SDK_URL = '/sdk/index.js';
const BLOBS_URL = '/blobs.js';
const HRTF_URL = '/hrtf.js';

/** Runs every SDK collector in the window context, as the SDK does on a page. */
async function runSdkInWindow(consentTier) {
  const sdk = await import(SDK_URL);
  const { payloadBlobs } = await import(BLOBS_URL);
  const startedAt = new Date().toISOString();
  const report = await sdk.runCollectors(sdk.collectors, {
    env: sdk.currentEnvironment(),
    context: 'window',
    consentTier,
  });
  return {
    ctx: 'window',
    registryVersion: sdk.REGISTRY_VERSION,
    startedAt,
    finishedAt: new Date().toISOString(),
    signals: report.results,
    skipped: report.skipped,
    blobs: payloadBlobs(report),
  };
}

/** Runs every SDK collector in a dedicated module worker (worker.js). */
function runSdkInWorker(consentTier) {
  return new Promise((resolve, reject) => {
    const worker = new Worker('/worker.js', { type: 'module' });
    worker.onmessage = (event) => {
      worker.terminate();
      if (event.data?.error) reject(new Error(event.data.error));
      else resolve(event.data);
    };
    worker.onerror = (event) => {
      worker.terminate();
      reject(new Error(`worker failed: ${event.message}`));
    };
    worker.postMessage({ consentTier, sdkUrl: SDK_URL, blobsUrl: BLOBS_URL });
  });
}

/**
 * Brings the page into the state every SDK run starts from: the HRTF database loaded at each
 * sample rate the collectors declare (hrtf.js explains the deadlock this prevents in Chromium).
 */
async function prepare() {
  if (typeof OfflineAudioContext !== 'function') return { hrtf: [] };
  const sdk = await import(SDK_URL);
  const { declaredSampleRates, loadHrtfDatabases } = await import(HRTF_URL);
  const rates = declaredSampleRates(sdk.collectors);
  return { hrtf: await loadHrtfDatabases(OfflineAudioContext, rates) };
}

async function runSdk({ contexts = ['window'], consentTier = 'T1' } = {}) {
  let prepared;
  try {
    prepared = await prepare();
  } catch (error) {
    // Nothing has been collected: the runner runs the probe again in a fresh renderer.
    return { preparationError: String(error?.message ?? error) };
  }
  const outputs = [];
  for (const ctx of contexts) {
    if (ctx === 'window') outputs.push(await runSdkInWindow(consentTier));
    else if (ctx === 'worker') outputs.push(await runSdkInWorker(consentTier));
    else throw new Error(`unsupported context ${ctx}`);
  }
  return { outputs, envSummary: envSummary(), prepared };
}

/** Canonical environment summary hashed into envDigest (docs/specs/dedup.md). */
function envSummary() {
  const brands = navigator.userAgentData?.brands ?? null;
  const summary = {
    userAgent: navigator.userAgent,
    platform: navigator.platform,
    languages: [...navigator.languages],
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    screen: [screen.width, screen.height, screen.colorDepth],
    devicePixelRatio,
    hardwareConcurrency: navigator.hardwareConcurrency,
  };
  if (brands) summary.uaBrands = brands.map((b) => `${b.brand}/${b.version}`);
  return summary;
}

function webglRenderer() {
  const canvas = document.createElement('canvas');
  const gl = canvas.getContext('webgl');
  if (!gl) return null;
  try {
    const info = gl.getExtension('WEBGL_debug_renderer_info');
    return info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
  } finally {
    gl.getExtension('WEBGL_lose_context')?.loseContext();
  }
}

/** What the browser reports about the pinned settings; the runner compares it with env.yaml. */
function envCheck() {
  const resolved = Intl.DateTimeFormat().resolvedOptions();
  return {
    userAgent: navigator.userAgent,
    language: navigator.language,
    languages: [...navigator.languages],
    timeZone: resolved.timeZone,
    locale: resolved.locale,
    screen: [screen.width, screen.height, screen.colorDepth],
    devicePixelRatio,
    colorScheme: matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light',
    webglRenderer: webglRenderer(),
  };
}

/** Median of five fetches from the loopback server: the round trip a network scenario adds. */
async function fetchRtt() {
  const times = [];
  for (let i = 0; i < 5; i++) {
    const started = performance.now();
    await (await fetch('/index.html', { cache: 'no-store' })).arrayBuffer();
    times.push(performance.now() - started);
  }
  times.sort((a, b) => a - b);
  return times[2];
}

function loadClassicScript(url) {
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = url;
    script.onload = () => resolve();
    script.onerror = () => reject(new Error(`cannot load ${url}`));
    document.head.append(script);
  });
}

/** Loads a pinned third-party script and evaluates the probe body with it (`mod`). */
async function runScript({ url, format, globalName, body }) {
  let mod;
  if (format === 'esm') {
    mod = await import(url);
  } else {
    await loadClassicScript(url);
    mod = globalThis[globalName];
  }
  const AsyncFunction = (async () => {}).constructor;
  return new AsyncFunction('mod', body)(mod);
}

window.nunchiHarness = { envCheck, fetchRtt, runSdk, runScript };
