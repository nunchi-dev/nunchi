// Runs on page load, from page script, for the tests that need a page without any user gesture:
// test code injected through the debugger can count as a gesture, page script never does.
//   ?tier=T4          runs every W2 collector the build exports at that consent tier
//   ?mode=construct   control: builds a live AudioContext the way an ungated collector would
import * as sdk from '/dist/index.js';

const params = new URLSearchParams(location.search);
const activation = () => (navigator.userActivation ? navigator.userActivation.hasBeenActive : null);

async function construct() {
  const Live = window.AudioContext ?? window.webkitAudioContext;
  if (!Live) return { state: null };
  const audio = new Live();
  const state = audio.state;
  await audio.close();
  return { state };
}

async function collect() {
  const collectors = [
    ...(sdk.renderCollectors ?? []),
    ...(sdk.audioCollectors ?? []),
    ...(sdk.mediaCollectors ?? []),
    ...(sdk.networkCollectors ?? []),
  ];
  const report = await sdk.runCollectors(collectors, {
    env: sdk.currentEnvironment(),
    context: 'window',
    consentTier: params.get('tier') ?? 'T1',
  });
  return { report: JSON.parse(JSON.stringify(report)) };
}

const activeBefore = activation();
window.__w2autorun = (params.get('mode') === 'construct' ? construct() : collect()).then(
  (result) => ({ ...result, activeBefore, activeAfter: activation() }),
);
