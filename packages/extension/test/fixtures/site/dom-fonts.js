// Test fixture: font probing with DOM elements, as common fingerprinting libraries do it. Each
// candidate family is set inline with a generic fallback and the element is measured.
(() => {
  const families = [
    'Andale Mono',
    'Arial Black',
    'Bahnschrift',
    'Calibri',
    'Cambria',
    'Candara',
    'Comic Sans MS',
    'Consolas',
    'Constantia',
    'Corbel',
    'Courier New',
    'Franklin Gothic',
    'Gabriola',
    'Georgia',
    'Impact',
    'Ink Free',
    'Lucida Console',
    'Malgun Gothic',
    'Palatino Linotype',
    'Segoe Print',
    'SimSun',
    'Tahoma',
    'Trebuchet MS',
    'Verdana',
    'Yu Gothic',
  ];
  const holder = document.createElement('div');
  holder.style.position = 'absolute';
  holder.style.left = '-9999px';
  document.body.appendChild(holder);
  const widths = [];
  for (const family of families) {
    const span = document.createElement('span');
    span.style.fontSize = '72px';
    span.style.fontFamily = `'${family}', monospace`;
    span.textContent = 'mmmmmmmmmmlli';
    holder.appendChild(span);
    widths.push(span.offsetWidth, span.offsetHeight);
  }
  holder.remove();
  window.__domFonts = widths;
})();
