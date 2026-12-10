import type { I18n } from '../i18n/index.js';
import { h, s } from './dom.js';

// Line chart of one FFT frame: frequency on x, level in dB on y. One series, so no legend; a
// crosshair readout follows the pointer and the arrow keys, and the full values are available in
// the details element below the chart (the table view).

const WIDTH = 640;
const HEIGHT = 220;
const PAD = { top: 12, right: 12, bottom: 34, left: 48 };

function niceStep(range: number, target: number): number {
  const raw = range / target;
  const magnitude = 10 ** Math.floor(Math.log10(raw));
  const normalized = raw / magnitude;
  const step = normalized < 1.5 ? 1 : normalized < 3 ? 2 : normalized < 7 ? 5 : 10;
  return step * magnitude;
}

export function spectrumChart(
  i18n: I18n,
  bins: Float32Array,
  sampleRate: number,
  fftSize: number,
  summary: string,
): HTMLElement {
  const { f, t } = i18n;
  const finite = Array.from(bins).filter(Number.isFinite);
  const low = finite.length > 0 ? Math.min(...finite) : -200;
  const high = finite.length > 0 ? Math.max(...finite) : 0;
  const yStep = niceStep(Math.max(1, high - low), 4);
  const yMin = Math.floor(low / yStep) * yStep;
  const yMax = Math.max(yMin + yStep, Math.ceil(high / yStep) * yStep);
  const nyquist = sampleRate / 2;
  const plotW = WIDTH - PAD.left - PAD.right;
  const plotH = HEIGHT - PAD.top - PAD.bottom;
  const x = (hz: number) => PAD.left + (hz / nyquist) * plotW;
  const y = (db: number) => PAD.top + ((yMax - db) / (yMax - yMin || 1)) * plotH;
  const hzOf = (i: number) => (i * sampleRate) / fftSize;

  let d = '';
  let pen = false;
  bins.forEach((value, i) => {
    if (!Number.isFinite(value)) {
      pen = false;
      return;
    }
    d += `${pen ? 'L' : 'M'}${x(hzOf(i)).toFixed(1)} ${y(value).toFixed(1)}`;
    pen = true;
  });

  const xStep = niceStep(nyquist, 4);
  const xTicks: number[] = [];
  for (let hz = 0; hz <= nyquist; hz += xStep) xTicks.push(hz);
  const yTicks: number[] = [];
  for (let db = yMin; db <= yMax; db += yStep) yTicks.push(db);

  const cursor = s('line', {
    class: 'chart-cursor',
    x1: PAD.left,
    x2: PAD.left,
    y1: PAD.top,
    y2: PAD.top + plotH,
    visibility: 'hidden',
  });
  const readout = h('p', { class: 'chart-readout', 'aria-hidden': 'true' }, ' ');
  let index = -1;
  const show = (i: number) => {
    index = Math.max(0, Math.min(bins.length - 1, i));
    const hz = hzOf(index);
    const value = bins[index] ?? Number.NaN;
    cursor.setAttribute('x1', x(hz).toFixed(1));
    cursor.setAttribute('x2', x(hz).toFixed(1));
    cursor.setAttribute('visibility', 'visible');
    readout.textContent = `${f.number(hz, 0)} Hz · ${Number.isFinite(value) ? f.number(value, 1) : '−∞'} dB`;
  };
  const titleId = 'spectrum-title';
  const descId = 'spectrum-desc';
  const svg = s(
    'svg',
    {
      class: 'chart',
      viewBox: `0 0 ${WIDTH} ${HEIGHT}`,
      role: 'img',
      'aria-labelledby': `${titleId} ${descId}`,
      tabindex: '0',
      onpointermove: (event: Event) => {
        const e = event as PointerEvent;
        const box = (e.currentTarget as SVGSVGElement).getBoundingClientRect();
        const px = ((e.clientX - box.left) / box.width) * WIDTH;
        show(Math.round((((px - PAD.left) / plotW) * nyquist * fftSize) / sampleRate));
      },
      onpointerleave: () => cursor.setAttribute('visibility', 'hidden'),
      onkeydown: (event: Event) => {
        const e = event as KeyboardEvent;
        const step = e.shiftKey ? 32 : 4;
        if (e.key === 'ArrowRight') show(index + step);
        else if (e.key === 'ArrowLeft') show(index - step);
        else if (e.key === 'Home') show(0);
        else if (e.key === 'End') show(bins.length - 1);
        else return;
        e.preventDefault();
      },
      onblur: () => cursor.setAttribute('visibility', 'hidden'),
    },
    s('title', { id: titleId }, t.ali.chartTitle),
    s('desc', { id: descId }, summary),
    yTicks.map((db) =>
      s(
        'g',
        { class: 'tick' },
        s('line', { class: 'grid', x1: PAD.left, x2: PAD.left + plotW, y1: y(db), y2: y(db) }),
        s('text', { x: PAD.left - 6, y: y(db) + 4, 'text-anchor': 'end' }, f.number(db, 0)),
      ),
    ),
    xTicks.map((hz) =>
      s(
        'text',
        { class: 'tick', x: x(hz), y: PAD.top + plotH + 18, 'text-anchor': 'middle' },
        f.compact(hz),
      ),
    ),
    s('line', {
      class: 'axis',
      x1: PAD.left,
      x2: PAD.left + plotW,
      y1: PAD.top + plotH,
      y2: PAD.top + plotH,
    }),
    s('path', { class: 'series', d }),
    cursor,
  );
  return h(
    'figure',
    { class: 'chart-figure' },
    h('figcaption', null, h('span', { class: 'caption-title' }, t.ali.chartTitle)),
    h('div', { class: 'chart-axes' }, h('span', null, t.ali.chartY), h('span', null, t.ali.chartX)),
    svg,
    readout,
  );
}
