// Test fixture: a script that probes hundreds of fonts and then, in the same task, uses canvas,
// WebGL and WebRTC with a STUN server on a private address. Every technique must be reported.
(() => {
  const ctx = document.createElement('canvas').getContext('2d');
  for (let i = 0; i < 380; i++) {
    ctx.font = `16px 'Probe Family ${i}', monospace`;
    ctx.measureText('mmmmmmmmmmlli');
  }
  const holder = document.createElement('div');
  document.body.appendChild(holder);
  for (let i = 0; i < 200; i++) {
    const span = document.createElement('span');
    span.style.fontFamily = `'Probe Element ${i}', monospace`;
    span.textContent = 'mmmmmmmmmmlli';
    holder.appendChild(span);
    void span.offsetWidth;
  }
  holder.remove();

  const canvas = document.createElement('canvas');
  canvas.width = 240;
  canvas.height = 60;
  const c2d = canvas.getContext('2d');
  c2d.font = '14px Arial';
  c2d.fillText('Cwm fjordbank glyphs vext quiz', 2, 15);
  canvas.toDataURL();

  const gl = document.createElement('canvas').getContext('webgl');
  const info = gl?.getExtension('WEBGL_debug_renderer_info');
  if (info) gl.getParameter(info.UNMASKED_RENDERER_WEBGL);

  const pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:192.168.0.1:3478' }] });
  pc.createDataChannel('probe');
  pc.createOffer()
    .then((offer) => pc.setLocalDescription(offer))
    .catch(() => {});
  window.__fontHeavy = true;
})();
