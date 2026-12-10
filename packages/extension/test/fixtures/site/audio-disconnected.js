// Test fixture: the silent graph of silent-audio.js, whose oscillator the script disconnects once
// it has read the analyser. The context keeps running, with a processor and no source.
(() => {
  const context = new AudioContext();
  const oscillator = context.createOscillator();
  oscillator.type = 'sawtooth';
  const analyser = context.createAnalyser();
  const processor = context.createScriptProcessor(4096, 1, 1);
  const gain = context.createGain();
  gain.gain.value = 0;
  oscillator.connect(analyser);
  analyser.connect(processor);
  processor.connect(gain);
  gain.connect(context.destination);
  processor.onaudioprocess = () => {
    processor.onaudioprocess = null;
    analyser.getFloatFrequencyData(new Float32Array(analyser.frequencyBinCount));
    oscillator.stop();
    oscillator.disconnect();
  };
  oscillator.start(0);
})();
