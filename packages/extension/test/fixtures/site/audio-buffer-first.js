// Test fixture: a sample that the page analyses, then an oscillator on the same analyser (review
// finding extension-docs-r9-3).
(() => {
  const context = new AudioContext();
  const analyser = context.createAnalyser();
  analyser.connect(context.destination);
  const sample = context.createBufferSource();
  sample.buffer = context.createBuffer(1, 4410, 44100);
  sample.connect(analyser);
  sample.start();
  const read = () => analyser.getFloatFrequencyData(new Float32Array(analyser.frequencyBinCount));
  read();
  const oscillator = context.createOscillator();
  oscillator.connect(analyser);
  oscillator.start();
  read();
  oscillator.stop(context.currentTime + 0.1);
})();
