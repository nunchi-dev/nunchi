// Test fixture: a recorder, as voice and meeting apps build one. The input feeds a script processor
// whose handler collects the samples, muted by a zero gain on the way to the output so the user
// does not hear themselves, and a level meter. The stream stands in for the microphone's: what
// matters is the node type, a MediaStreamAudioSourceNode, and no permission prompt is needed.
(() => {
  const ctx = new AudioContext();
  const stream = new AudioContext().createMediaStreamDestination().stream;
  const source = ctx.createMediaStreamSource(stream);
  const processor = ctx.createScriptProcessor(4096, 1, 1);
  const chunks = [];
  processor.onaudioprocess = (event) => {
    if (chunks.length < 4) chunks.push(event.inputBuffer.getChannelData(0).length);
  };
  const mute = ctx.createGain();
  mute.gain.value = 0;
  source.connect(processor);
  processor.connect(mute);
  mute.connect(ctx.destination);
  const meter = ctx.createAnalyser();
  meter.fftSize = 256;
  source.connect(meter);
  const levels = new Uint8Array(meter.frequencyBinCount);
  const timer = setInterval(() => meter.getByteFrequencyData(levels), 200);
  setTimeout(() => clearInterval(timer), 1500);
  window.__recorder = { chunks };
})();
