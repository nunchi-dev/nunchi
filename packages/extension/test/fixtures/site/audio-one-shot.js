// Test fixture: the silent graph of silent-audio.js, read once, after which the page closes one
// context and suspends another at once (review finding extension-docs-r8-1).
(() => {
  for (const stop of ['close', 'suspend']) {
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
    processor.onaudioprocess = () => {
      processor.onaudioprocess = null;
      analyser.getFloatFrequencyData(new Float32Array(analyser.frequencyBinCount));
      context[stop]();
    };
    oscillator.start(0);
  }
})();
