// Test fixture: a metronome whose clicks of 80 ms each have a gain that the page does not write
// (review finding extension-docs-r9-1), with a level meter, which the user mutes after 1.2 s.
(() => {
  for (const make of [
    (context) => context.createGain(),
    (context) => new GainNode(context, { gain: 0.3 }),
  ]) {
    const context = new AudioContext();
    const meter = context.createAnalyser();
    const volume = context.createGain();
    volume.gain.value = 0.8;
    meter.connect(volume);
    volume.connect(context.destination);
    const click = () => {
      const oscillator = context.createOscillator();
      const gain = make(context);
      oscillator.connect(gain);
      gain.connect(meter);
      oscillator.start();
      oscillator.stop(context.currentTime + 0.08);
    };
    click();
    const clicks = setInterval(click, 400);
    const levels = new Uint8Array(meter.frequencyBinCount);
    const reads = setInterval(() => meter.getByteFrequencyData(levels), 100);
    setTimeout(() => {
      volume.gain.value = 0;
    }, 1200);
    setTimeout(() => {
      clearInterval(clicks);
      clearInterval(reads);
    }, 2000);
  }
})();
