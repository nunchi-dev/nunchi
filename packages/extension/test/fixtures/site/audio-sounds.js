// Test fixture (review finding extension-docs-4): short sounds heard between two snapshots, each in
// its own context. The oscillators stay connected after they stop, so every follow-up snapshot
// shows a source behind a gain that reads 0.
(() => {
  const sounds = [];
  const sound = (play) => {
    const context = new AudioContext();
    const oscillator = context.createOscillator();
    const gain = context.createGain();
    play(context, oscillator, gain);
    sounds.push(context.state);
  };
  // A notification ding: the gain starts at 0, rises to 0.3 and decays back towards 0.
  sound((context, oscillator, gain) => {
    gain.gain.value = 0;
    oscillator.connect(gain);
    gain.connect(context.destination);
    const t = context.currentTime;
    gain.gain.linearRampToValueAtTime(0.3, t + 0.05);
    gain.gain.setTargetAtTime(0, t + 0.1, 0.02);
    oscillator.start(t);
    oscillator.stop(t + 0.4);
  });
  // A beep at the default gain of 1, cut by a value scheduled once the graph is connected.
  sound((context, oscillator, gain) => {
    oscillator.connect(gain);
    gain.connect(context.destination);
    const t = context.currentTime;
    oscillator.start(t);
    gain.gain.setValueAtTime(0, t + 0.3);
  });
  // The same beep, with the cut scheduled before the gain joins the graph.
  sound((context, oscillator, gain) => {
    const t = context.currentTime;
    gain.gain.setValueAtTime(0, t + 0.3);
    oscillator.connect(gain);
    gain.connect(context.destination);
    oscillator.start(t);
  });
  window.__audioSounds = sounds;
})();
