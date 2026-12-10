// Test fixture (review finding extension-docs-r2-1): the silent graph of silent-audio.js, with the
// gain zeroed through automation once the graph is connected. Right after setValueAtTime() the
// gain getter can still return 1 (it follows the audio thread), so the snapshots taken while the
// page builds the graph look audible.
(() => {
  const context = new AudioContext();
  const oscillator = context.createOscillator();
  oscillator.type = 'sawtooth';
  const analyser = context.createAnalyser();
  const processor = context.createScriptProcessor(4096, 1, 1);
  const gain = context.createGain();
  oscillator.connect(analyser);
  analyser.connect(processor);
  processor.connect(gain);
  gain.connect(context.destination);
  gain.gain.setValueAtTime(0, context.currentTime);
  const result = { bins: 0 };
  processor.onaudioprocess = () => {
    if (result.bins > 0) return;
    const bins = new Float32Array(analyser.frequencyBinCount);
    analyser.getFloatFrequencyData(bins);
    result.bins = bins.length;
  };
  oscillator.start(0);
})();
