// Test fixture: the page plays a silent buffer to unlock the context, then analyses an oscillator,
// and disconnects it before it reads (review finding extension-docs-r9-2).
(() => {
  const context = new AudioContext();
  const unlock = context.createBufferSource();
  unlock.buffer = context.createBuffer(1, 1, 22050);
  unlock.connect(context.destination);
  unlock.start();
  const oscillator = context.createOscillator();
  const analyser = context.createAnalyser();
  const gain = context.createGain();
  gain.gain.value = 0;
  oscillator.connect(analyser);
  analyser.connect(gain);
  gain.connect(context.destination);
  oscillator.start();
  setTimeout(() => {
    oscillator.stop();
    oscillator.disconnect();
    analyser.getFloatFrequencyData(new Float32Array(analyser.frequencyBinCount));
    context.close();
  }, 300);
})();
