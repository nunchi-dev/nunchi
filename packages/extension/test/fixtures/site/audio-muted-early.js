// Test fixture: the silent graph of silent-audio.js with its zero gain before the processor, which
// reaches the speakers itself: oscillator → analyser → Gain(0) → ScriptProcessor → destination.
(() => {
  const context = new AudioContext();
  const oscillator = context.createOscillator();
  oscillator.type = 'sawtooth';
  const analyser = context.createAnalyser();
  const gain = context.createGain();
  gain.gain.value = 0;
  const processor = context.createScriptProcessor(4096, 1, 1);
  oscillator.connect(analyser);
  analyser.connect(gain);
  gain.connect(processor);
  processor.connect(context.destination);
  processor.onaudioprocess = () => {
    processor.onaudioprocess = null;
    analyser.getFloatFrequencyData(new Float32Array(analyser.frequencyBinCount));
  };
  oscillator.start(0);
})();
