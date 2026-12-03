// Loads Chromium's HRTF database before the SDK runs (window harness, harness.js).
//
// Chromium can deadlock an offline render of an HRTF panner (third_party/blink/renderer/platform/
// audio/hrtf_database_loader.cc). Before its first HRTF quantum the render thread calls
// WaitForLoaderThreadCompletion(), which takes the loader's lock and then waits for a task queued
// on the loader thread behind LoadTask; LoadTask takes the same lock. When the render thread gets
// there before the loader thread has started LoadTask (other graphs keep the CPUs busy, as
// audio.offline.variants does with its twelve contexts), neither ever finishes, and every later
// HRTF graph at that sample rate waits on the same lock. The loader is shared per renderer process
// and sample rate, so the harness loads it on the idle page first and keeps it: the SDK's graphs
// then find the database loaded and cannot deadlock. No sample changes, because an offline HRTF
// render always waits for the complete database.

/** Time the loader thread gets to take its lock before the preparation render asks for it. */
const HEAD_START_MS = 50;
const LOAD_TIMEOUT_MS = 30_000;
/** Two render quanta beyond the HRTF panner's latency at 44.1 and 48 kHz. */
const LENGTH = 1024;

/** Contexts of the loaded databases: the page keeps them, a released loader would load again. */
const kept = [];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Every sample rate the collectors declare in their registry params (`sampleRate` members). */
export function declaredSampleRates(collectors) {
  const rates = new Set();
  const visit = (value) => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
    } else if (value !== null && typeof value === 'object') {
      for (const [key, inner] of Object.entries(value)) {
        if (key === 'sampleRate' && typeof inner === 'number') rates.add(inner);
        else visit(inner);
      }
    }
  };
  for (const collector of collectors) visit(collector.params);
  return [...rates].sort((a, b) => a - b);
}

function audible(buffer) {
  for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
    if (buffer.getChannelData(channel).some((sample) => sample !== 0)) return true;
  }
  return false;
}

/**
 * Loads the HRTF database for each sample rate and keeps it for the page's lifetime. Resolves to
 * `{sampleRate, ms}` per rate (ms: the preparation render, database load included). Rejects when
 * a render does not finish in time (the deadlock hit the preparation itself, and this renderer
 * can no longer render HRTF graphs at that rate) or renders silence (the panner skipped the
 * database).
 */
export async function loadHrtfDatabases(
  Offline,
  sampleRates,
  { headStartMs = HEAD_START_MS, timeoutMs = LOAD_TIMEOUT_MS } = {},
) {
  const loaded = [];
  for (const sampleRate of sampleRates) {
    const audio = new Offline(2, LENGTH, sampleRate);
    const source = audio.createOscillator();
    source.frequency.value = 1000;
    const panner = audio.createPanner();
    panner.panningModel = 'HRTF'; // starts the loader thread for this sample rate
    panner.positionX.value = 1;
    panner.positionY.value = 0.5;
    panner.positionZ.value = -1;
    source.connect(panner);
    panner.connect(audio.destination);
    source.start(0);
    kept.push(audio);
    await sleep(headStartMs);
    const started = performance.now();
    let timer;
    const buffer = await Promise.race([
      audio.startRendering(),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
      }),
    ]);
    clearTimeout(timer);
    if (buffer === null) {
      throw new Error(
        `the HRTF database for ${sampleRate} Hz did not load within ${timeoutMs} ms ` +
          "(Chromium's HRTF loader deadlocked; this renderer cannot render HRTF graphs)",
      );
    }
    if (!audible(buffer)) {
      throw new Error(`the HRTF graph at ${sampleRate} Hz rendered silence`);
    }
    loaded.push({ sampleRate, ms: Math.round(performance.now() - started) });
  }
  return loaded;
}

/** How many prepared contexts the page keeps (tests). */
export const keptContexts = () => kept.length;
