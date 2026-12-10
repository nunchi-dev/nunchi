// Test fixture: everyday API use that must not be reported.
(() => {
  // A visible animation canvas, a 1×1 colour pick and a JPEG export.
  const canvas = document.createElement('canvas');
  canvas.width = 300;
  canvas.height = 150;
  document.body.appendChild(canvas);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#3a7';
  ctx.fillRect(10, 10, 100, 100);
  ctx.getImageData(5, 5, 1, 1);
  canvas.toDataURL('image/jpeg', 0.8);

  // Audible audio: an oscillator at gain 0.2, no analysis.
  const context = new AudioContext();
  const oscillator = context.createOscillator();
  const gain = context.createGain();
  gain.gain.value = 0.2;
  oscillator.connect(gain);
  gain.connect(context.destination);
  oscillator.start();
  oscillator.stop(context.currentTime + 0.05);
  setTimeout(() => context.close(), 200);

  // A handful of web fonts set on elements.
  for (const family of ['Inter', 'Roboto', 'Noto Sans KR']) {
    const span = document.createElement('span');
    span.style.fontFamily = `'${family}', sans-serif`;
    span.textContent = family;
    document.body.appendChild(span);
  }

  // An ordinary API call to the page's own origin.
  fetch('/api/feed').catch(() => {});
  window.__benign = true;
})();
