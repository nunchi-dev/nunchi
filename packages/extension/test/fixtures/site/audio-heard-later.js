// Test fixture: three contexts that start out like silent-audio.js, read by a meter, as a synth's
// or a visualizer's may, and are heard once the user plays something, 4.2 s later: a note on nodes
// of its own, the gain turned up and down again, and a processor that plays by itself (review
// findings extension-docs-r7-1 and -r7-2). 4.2 s leaves Firefox, whose contexts start running
// about a second late, time to be judged silent first.
(() => {
  const quiet = () => {
    const context = new AudioContext();
    const oscillator = context.createOscillator();
    const gain = context.createGain();
    gain.gain.value = 0;
    const meter = context.createAnalyser();
    oscillator.connect(gain);
    oscillator.connect(meter);
    gain.connect(context.destination);
    oscillator.start();
    const levels = new Uint8Array(meter.frequencyBinCount);
    const timer = setInterval(() => meter.getByteFrequencyData(levels), 100);
    setTimeout(() => clearInterval(timer), 1000);
    return { context, gain };
  };
  const sounds = [
    ({ context }) => {
      const oscillator = context.createOscillator();
      const gain = context.createGain();
      gain.gain.value = 0.5;
      oscillator.connect(gain);
      gain.connect(context.destination);
      oscillator.start();
      oscillator.stop(context.currentTime + 0.1);
    },
    ({ context, gain }) => {
      const now = context.currentTime;
      gain.gain.setValueAtTime(0, now);
      gain.gain.linearRampToValueAtTime(0.5, now + 0.05);
      gain.gain.linearRampToValueAtTime(0, now + 0.1);
    },
    ({ context }) => {
      const processor = context.createScriptProcessor(4096, 0, 1);
      processor.connect(context.destination);
    },
  ];
  for (const play of sounds) {
    const made = quiet();
    setTimeout(() => play(made), 4200);
  }
})();
