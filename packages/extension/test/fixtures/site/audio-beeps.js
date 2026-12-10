// Test fixture: a metronome, whose beeps of 80 ms are heard, with a meter on its output that starts
// to read after the first one (review finding extension-docs-r8-2).
(() => {
  const context = new AudioContext();
  const meter = context.createAnalyser();
  meter.connect(context.destination);
  const beep = () => {
    const oscillator = context.createOscillator();
    const gain = context.createGain();
    oscillator.connect(gain);
    gain.connect(meter);
    const at = context.currentTime;
    gain.gain.setValueAtTime(0.3, at);
    gain.gain.linearRampToValueAtTime(0, at + 0.08);
    oscillator.start(at);
    oscillator.stop(at + 0.08);
  };
  beep();
  const beeps = setInterval(beep, 400);
  const levels = new Uint8Array(meter.frequencyBinCount);
  const reads = setInterval(() => meter.getByteFrequencyData(levels), 100);
  setTimeout(() => {
    clearInterval(beeps);
    clearInterval(reads);
  }, 1500);
})();
