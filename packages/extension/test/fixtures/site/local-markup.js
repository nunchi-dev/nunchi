// Test fixture: element loads to local addresses that no hooked property setter sees (markup in
// the page, setAttribute, innerHTML), and one fetch the observer also reports. The test harness
// aborts these requests; nothing leaves the browser.
(() => {
  document.getElementById('later').setAttribute('src', 'http://10.0.0.1/logo.png');
  document.getElementById('holder').innerHTML =
    '<img src="http://[::1]:8080/x.png"><img src="http://127.0.0.2/y.png">';
  fetch('http://localhost:47998/status', { mode: 'no-cors' }).catch(() => {});
})();
