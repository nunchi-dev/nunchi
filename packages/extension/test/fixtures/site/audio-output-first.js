// Test fixture: a graph built from the speakers back, whose handler reads the samples (review
// finding extension-docs-r8-4): the oscillator is connected last.
(() => {
  const context = new AudioContext();
  const processor = context.createScriptProcessor(4096, 1, 1);
  processor.connect(context.destination);
  const reads = [];
  processor.onaudioprocess = (event) => {
    if (reads.length < 2) reads.push(event.inputBuffer.getChannelData(0)[100]);
  };
  const oscillator = context.createOscillator();
  const compressor = context.createDynamicsCompressor();
  oscillator.connect(compressor);
  compressor.connect(processor);
  oscillator.start();
})();
