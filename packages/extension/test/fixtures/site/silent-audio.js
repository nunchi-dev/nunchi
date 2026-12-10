// Test fixture: the "silent audio" graph reported on AliExpress in August 2026, rebuilt from the
// public descriptions (docs/research/aliexpress-webaudio-2026.md): a live AudioContext with a
// sawtooth oscillator → AnalyserNode → ScriptProcessorNode(4096, 1, 1) → GainNode(0) →
// destination, one getFloatFrequencyData readback on the first audioprocess event, a 1 s
// timeout marker, and no close().
(() => {
  const context = new AudioContext();
  const oscillator = context.createOscillator();
  oscillator.type = 'sawtooth';
  const analyser = context.createAnalyser();
  const processor = context.createScriptProcessor(4096, 1, 1);
  const gain = context.createGain();
  gain.gain.value = 0;
  oscillator.connect(analyser);
  analyser.connect(processor);
  processor.connect(gain);
  gain.connect(context.destination);
  const result = { bins: 0, latency: `${context.baseLatency}+${context.state}`, timedOut: false };
  window.__silentAudio = result;
  processor.onaudioprocess = () => {
    if (result.bins > 0) return;
    const bins = new Float32Array(analyser.frequencyBinCount);
    analyser.getFloatFrequencyData(bins);
    result.bins = bins.length;
  };
  setTimeout(() => {
    if (result.bins === 0) result.timedOut = true;
  }, 1000);
  oscillator.start(0);
})();
