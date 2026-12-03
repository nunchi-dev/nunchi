// Test fixture: a canvas fingerprint (text on a detached canvas, read back), with probes the test
// can call again after the page comes back from the back/forward cache.
(() => {
  const probeCanvas = () => {
    const canvas = document.createElement('canvas');
    canvas.width = 240;
    canvas.height = 60;
    const ctx = canvas.getContext('2d');
    ctx.font = '14px Arial';
    ctx.fillText('Cwm fjordbank glyphs vext quiz', 2, 15);
    return canvas.toDataURL().length;
  };
  const probeWebgl = () => {
    const gl = document.createElement('canvas').getContext('webgl');
    const info = gl?.getExtension('WEBGL_debug_renderer_info');
    return info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : '';
  };
  window.__probeCanvas = probeCanvas;
  window.__probeWebgl = probeWebgl;
  window.__persisted = [];
  addEventListener('pageshow', (event) => window.__persisted.push(event.persisted));
  window.__canvas = probeCanvas();
})();
