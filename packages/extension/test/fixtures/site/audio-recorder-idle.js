// Test fixture: two recorders as in audio-recorder.js, one paused (its input is disconnected) and
// one still waiting for the microphone (it has no input yet).
(() => {
  const record = (connected) => {
    const ctx = new AudioContext();
    const processor = ctx.createScriptProcessor(4096, 1, 1);
    processor.onaudioprocess = (event) => event.inputBuffer.getChannelData(0).length;
    const mute = ctx.createGain();
    mute.gain.value = 0;
    processor.connect(mute);
    mute.connect(ctx.destination);
    if (!connected) return;
    const stream = new AudioContext().createMediaStreamDestination().stream;
    const source = ctx.createMediaStreamSource(stream);
    source.connect(processor);
    const meter = ctx.createAnalyser();
    source.connect(meter);
    meter.getByteFrequencyData(new Uint8Array(meter.frequencyBinCount));
    setTimeout(() => source.disconnect(), 300);
  };
  record(true);
  record(false);
})();
