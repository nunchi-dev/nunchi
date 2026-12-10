// Test fixture: a public page reaching into the visitor's machine and local network. The test
// harness aborts these requests; nothing leaves the browser.
(() => {
  fetch('http://127.0.0.1:47613/status', { mode: 'no-cors' }).catch(() => {});
  const image = new Image();
  image.src = 'http://192.168.0.1/favicon.ico';
  try {
    const socket = new WebSocket('ws://localhost:47613/');
    socket.onerror = () => {};
  } catch {}
})();
