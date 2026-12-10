// Test fixture: a synth whose envelope drives the gain through its parameter, as Tone.js builds an
// AmplitudeEnvelope: the gain node is created at 0, the envelope signal is connected to its `gain`
// parameter and the parameter itself is set to 0, so every value the page writes to the gain is 0
// while the note is heard. A meter reads the level back, as a visualizer does.
(() => {
  const ctx = new AudioContext();
  const oscillator = ctx.createOscillator();
  const envelope = ctx.createGain();
  envelope.gain.value = 0;
  const signal = ctx.createConstantSource();
  signal.offset.value = 0;
  signal.connect(envelope.gain);
  envelope.gain.setValueAtTime(0, 0);
  oscillator.connect(envelope);
  envelope.connect(ctx.destination);
  const meter = ctx.createAnalyser();
  envelope.connect(meter);
  oscillator.start();
  signal.start();
  // A note: attack, sustain, release.
  const now = ctx.currentTime;
  signal.offset.setValueAtTime(0, now);
  signal.offset.linearRampToValueAtTime(0.8, now + 0.05);
  signal.offset.setValueAtTime(0.8, now + 2.5);
  signal.offset.linearRampToValueAtTime(0, now + 3);
  const values = new Float32Array(meter.frequencyBinCount);
  const timer = setInterval(() => meter.getFloatFrequencyData(values), 100);
  setTimeout(() => clearInterval(timer), 1500);
})();
