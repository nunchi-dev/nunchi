/**
 * Scripts of the synthetic web. Fictional vendors on reserved `.test` domains, each exercising a
 * known set of techniques. The vendor scripts derive their collection endpoint from their own URL,
 * so the same bytes work from the vendor host, a site's own origin or a CNAME subdomain.
 */

import type { Technique } from '@nunchi/extension/core';

export interface SyntheticScript {
  /** Vendor rule id, or undefined for site-owned code. */
  vendor?: string;
  techniques: Technique[];
  code: string;
}

const FONT_LIST = [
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

const fonts = JSON.stringify(FONT_LIST);

/** Alpha Fingerprinting: canvas, GPU renderer and canvas font probing, then a beacon. */
const alpha = `(() => {
  const own = document.currentScript ? new URL(document.currentScript.src) : new URL(location.href);
  const result = {};
  const canvas = document.createElement('canvas');
  canvas.width = 220;
  canvas.height = 30;
  const ctx = canvas.getContext('2d');
  ctx.font = '14px Arial';
  ctx.fillText('Alpha probe, 0123456789', 2, 20);
  result.canvas = canvas.toDataURL().length;
  const gl = document.createElement('canvas').getContext('webgl');
  if (gl) {
    const info = gl.getExtension('WEBGL_debug_renderer_info');
    if (info) result.gpu = gl.getParameter(info.UNMASKED_RENDERER_WEBGL);
  }
  const probe = document.createElement('canvas').getContext('2d');
  result.fonts = ${fonts}.filter((family) => {
    probe.font = "48px '" + family + "', monospace";
    const width = probe.measureText('mmmmmmmmmmlli').width;
    probe.font = '48px monospace';
    return width !== probe.measureText('mmmmmmmmmmlli').width;
  }).length;
  setTimeout(() => navigator.sendBeacon(new URL('/c', own.origin).href, JSON.stringify(result)), 50);
})();
`;

/** Bravo Bot Shield: the AliExpress-style silent audio graph and a STUN probe. */
const bravo = `(() => {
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
  let read = false;
  processor.onaudioprocess = () => {
    if (read) return;
    read = true;
    analyser.getFloatFrequencyData(new Float32Array(analyser.frequencyBinCount));
  };
  oscillator.start(0);
  const pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:stun.bravo-shield.test:3478' }] });
  pc.createDataChannel('b');
  pc.createOffer().then((offer) => pc.setLocalDescription(offer)).catch(() => {});
})();
`;

/** Charlie Metrics: CSS font probing and the classic offline audio fingerprint. */
const charlie = `(() => {
  const holder = document.createElement('div');
  holder.style.position = 'absolute';
  holder.style.left = '-9999px';
  document.body.appendChild(holder);
  for (const family of ${fonts}) {
    const span = document.createElement('span');
    span.style.fontFamily = "'" + family + "', monospace";
    span.textContent = 'mmmmmmmmmmlli';
    holder.appendChild(span);
    void span.offsetWidth;
  }
  holder.remove();
  const offline = new OfflineAudioContext(1, 5000, 44100);
  const oscillator = offline.createOscillator();
  oscillator.type = 'triangle';
  oscillator.frequency.value = 10000;
  const compressor = offline.createDynamicsCompressor();
  oscillator.connect(compressor);
  compressor.connect(offline.destination);
  oscillator.start(0);
  offline.startRendering().catch(() => {});
})();
`;

/** Delta Local Sync: reaches into the machine and LAN, including a STUN server on loopback. */
const delta = `(() => {
  fetch('http://127.0.0.1:47613/status', { mode: 'no-cors' }).catch(() => {});
  const image = new Image();
  image.src = 'http://192.168.0.1/probe.png';
  try {
    const socket = new WebSocket('ws://localhost:47613/');
    socket.onerror = () => {};
  } catch {}
  const pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:127.0.0.1:12580' }] });
  pc.createDataChannel('d');
  pc.createOffer().then((offer) => pc.setLocalDescription(offer)).catch(() => {});
})();
`;

/** Echo Analytics: an ordinary page-view beacon; must produce no findings. */
const echo = `(() => {
  navigator.sendBeacon('/collect', JSON.stringify({ path: location.pathname, t: Date.now() }));
})();
`;

/** Site-owned inline code: offline audio and a canvas readback. */
export const INLINE_FINGERPRINT = `(() => {
  const canvas = document.createElement('canvas');
  canvas.width = 120;
  canvas.height = 40;
  const ctx = canvas.getContext('2d');
  ctx.fillText('inline probe', 4, 20);
  canvas.toDataURL();
  const offline = new OfflineAudioContext(1, 5000, 44100);
  const oscillator = offline.createOscillator();
  oscillator.type = 'triangle';
  oscillator.connect(offline.destination);
  oscillator.start(0);
  offline.startRendering().catch(() => {});
})();`;

/** Site-owned inline code that uses the same APIs in everyday ways. */
export const INLINE_BENIGN = `(() => {
  const canvas = document.createElement('canvas');
  canvas.width = 300;
  canvas.height = 120;
  document.body.appendChild(canvas);
  const ctx = canvas.getContext('2d');
  ctx.fillRect(10, 10, 80, 80);
  ctx.getImageData(1, 1, 1, 1);
  canvas.toDataURL('image/jpeg', 0.7);
  for (const family of ['Inter', 'Roboto', 'Noto Sans KR']) {
    const span = document.createElement('span');
    span.style.fontFamily = "'" + family + "', sans-serif";
    span.textContent = family;
    document.body.appendChild(span);
  }
})();`;

export const SCRIPTS = {
  alpha: { vendor: 'alpha', techniques: ['canvas', 'webgl', 'fonts', 'server-side'], code: alpha },
  bravo: { vendor: 'bravo', techniques: ['audio', 'webrtc'], code: bravo },
  charlie: { vendor: 'charlie', techniques: ['audio', 'fonts'], code: charlie },
  delta: { vendor: 'delta', techniques: ['webrtc', 'local-network'], code: delta },
  echo: { vendor: 'echo', techniques: [], code: echo },
} as const satisfies Record<string, SyntheticScript>;

export type ScriptName = keyof typeof SCRIPTS;

export const VENDOR_RULES = [
  {
    id: 'alpha',
    name: 'Alpha Fingerprinting',
    hosts: ['alpha-fp.test'],
    source: 'Radar self-test',
  },
  {
    id: 'bravo',
    name: 'Bravo Bot Shield',
    hosts: ['bravo-shield.test'],
    source: 'Radar self-test',
  },
  {
    id: 'charlie',
    name: 'Charlie Metrics',
    hosts: ['charlie-metrics.test'],
    source: 'Radar self-test',
  },
  { id: 'delta', name: 'Delta Local Sync', hosts: ['delta-sync.test'], source: 'Radar self-test' },
  { id: 'echo', name: 'Echo Analytics', hosts: ['echo-analytics.test'], source: 'Radar self-test' },
];

export const BLOCKLIST = `! Radar self-test block list
||cdn.alpha-fp.test^
||alpha-fp.test^$third-party
||static.bravo-shield.test^$script
||charlie-metrics.test^$script,third-party
@@||cdn.echo-analytics.test^
`;
