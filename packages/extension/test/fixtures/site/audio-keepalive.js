// Test fixture: a context kept alive by a silent oscillator nobody reads, with two beeps on nodes of
// their own (review finding extension-docs-r6-2).
(() => {
  const context = new AudioContext();
  const oscillator = context.createOscillator();
  const gain = context.createGain();
  gain.gain.value = 0;
  oscillator.connect(gain);
  gain.connect(context.destination);
  oscillator.start();
  const beep = () => {
    const tone = context.createOscillator();
    const volume = context.createGain();
    volume.gain.value = 0.5;
    tone.connect(volume);
    volume.connect(context.destination);
    tone.start();
    tone.stop(context.currentTime + 0.1);
  };
  setTimeout(beep, 500);
  setTimeout(beep, 900);
})();
