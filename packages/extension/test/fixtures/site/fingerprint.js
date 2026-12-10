// Test fixture: a third-party fingerprinting script that exercises every other detector.
(() => {
  const results = {};
  window.__fingerprint = results;

  // Canvas: text on a detached canvas, read back as PNG.
  const canvas = document.createElement('canvas');
  canvas.width = 240;
  canvas.height = 60;
  const ctx = canvas.getContext('2d');
  ctx.textBaseline = 'top';
  ctx.font = '14px Arial';
  ctx.fillStyle = '#f60';
  ctx.fillRect(125, 1, 62, 20);
  ctx.fillStyle = '#069';
  ctx.fillText('Cwm fjordbank glyphs vext quiz, 😃', 2, 15);
  results.canvas = canvas.toDataURL().length;

  // WebGL: unmasked renderer, parameter enumeration, pixel readback.
  const glCanvas = document.createElement('canvas');
  glCanvas.width = 64;
  glCanvas.height = 64;
  const gl = glCanvas.getContext('webgl');
  if (gl) {
    const info = gl.getExtension('WEBGL_debug_renderer_info');
    if (info) results.renderer = gl.getParameter(info.UNMASKED_RENDERER_WEBGL);
    results.extensions = (gl.getSupportedExtensions() || []).length;
    for (const shader of [gl.VERTEX_SHADER, gl.FRAGMENT_SHADER]) {
      for (const precision of [gl.LOW_FLOAT, gl.MEDIUM_FLOAT, gl.HIGH_FLOAT]) {
        gl.getShaderPrecisionFormat(shader, precision);
      }
    }
    gl.clearColor(0.2, 0.4, 0.6, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    const pixels = new Uint8Array(64 * 64 * 4);
    gl.readPixels(0, 0, 64, 64, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
    results.pixels = pixels[0];
  }

  // Fonts: canvas measurement of many candidate families with a generic fallback.
  const families = [
    'Andale Mono',
    'Arial Black',
    'Arial Narrow',
    'Bahnschrift',
    'Calibri',
    'Cambria',
    'Candara',
    'Comic Sans MS',
    'Consolas',
    'Constantia',
    'Corbel',
    'Courier New',
    'Ebrima',
    'Franklin Gothic',
    'Gabriola',
    'Gadugi',
    'Georgia',
    'HoloLens MDL2 Assets',
    'Impact',
    'Ink Free',
    'Javanese Text',
    'Leelawadee UI',
    'Lucida Console',
    'Lucida Sans Unicode',
    'Malgun Gothic',
    'Marlett',
    'Microsoft Himalaya',
    'Microsoft JhengHei',
    'MS Gothic',
    'Palatino Linotype',
    'Segoe Print',
    'Segoe Script',
    'SimSun',
    'Sylfaen',
    'Tahoma',
    'Trebuchet MS',
    'Verdana',
    'Webdings',
    'Wingdings',
    'Yu Gothic',
  ];
  const probe = document.createElement('canvas').getContext('2d');
  results.fonts = families.filter((family) => {
    probe.font = `72px '${family}', monospace`;
    const width = probe.measureText('mmmmmmmmmmlli').width;
    probe.font = '72px monospace';
    return width !== probe.measureText('mmmmmmmmmmlli').width;
  }).length;

  // Offline audio: the classic triangle 10 kHz oscillator through a DynamicsCompressor.
  const offline = new OfflineAudioContext(1, 5000, 44100);
  const oscillator = offline.createOscillator();
  oscillator.type = 'triangle';
  oscillator.frequency.value = 10000;
  const compressor = offline.createDynamicsCompressor();
  compressor.threshold.value = -50;
  compressor.knee.value = 40;
  compressor.ratio.value = 12;
  compressor.attack.value = 0;
  compressor.release.value = 0.25;
  oscillator.connect(compressor);
  compressor.connect(offline.destination);
  oscillator.start(0);
  results.audio = offline.startRendering().then((buffer) => {
    let sum = 0;
    const data = buffer.getChannelData(0);
    for (let i = 4500; i < 5000; i++) sum += Math.abs(data[i]);
    results.audioSum = sum;
    return sum;
  });

  // WebRTC: gather candidates through a STUN server without any media.
  const pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:stun.tracker.example:3478' }] });
  pc.createDataChannel('probe');
  pc.onicecandidate = (event) => {
    if (event.candidate) results.candidate = event.candidate.candidate.length;
  };
  pc.createOffer()
    .then((offer) => pc.setLocalDescription(offer))
    .then(() => {
      results.sdp = pc.localDescription ? pc.localDescription.sdp.length : 0;
    })
    .catch(() => {});

  // Upload the collected values.
  setTimeout(() => {
    navigator.sendBeacon('https://collect.tracker.example/c', JSON.stringify(results));
  }, 300);
})();
