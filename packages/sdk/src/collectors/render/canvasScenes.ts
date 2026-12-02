import type { Canvas2D } from './canvasSurface.js';

/**
 * Canvas 2D scenes of render.canvas2d (catalog R1); registry `params.variants` lists the names in
 * this order. Every scene draws on a fresh canvas, so no state leaks between scenes.
 */
export interface CanvasScene {
  readonly name: string;
  readonly width: number;
  readonly height: number;
  draw(context: Canvas2D): void;
}

/** 😃 written as a surrogate pair, as FingerprintJS does, so that bundlers cannot re-encode it. */
const SMILEY = String.fromCharCode(55357, 56835);

/**
 * FingerprintJS text image ("FPJS canvas image 1" in the Mozilla CCS 2026 tables; Akamai collects
 * the same image). Reproduced from FingerprintJS `src/sources/canvas.ts` (MIT) so that adapters can
 * recompute FingerprintJS values from our raw PNG.
 */
const fpjsText: CanvasScene = {
  name: 'fpjs-text',
  width: 240,
  height: 60,
  draw(context) {
    context.textBaseline = 'alphabetic';
    context.fillStyle = '#f60';
    context.fillRect(100, 1, 62, 20);
    context.fillStyle = '#069';
    context.font = '11pt "Times New Roman"';
    const text = `Cwm fjordbank gly ${SMILEY}`;
    context.fillText(text, 2, 15);
    context.fillStyle = 'rgba(102, 204, 0, 0.2)';
    context.font = '18pt Arial';
    context.fillText(text, 4, 45);
  },
};

/**
 * FingerprintJS geometry image ("FPJS canvas image 2"): multiply blending and even-odd winding.
 * As in the original, the winding arcs extend the last circle's path (no `beginPath`).
 */
const fpjsGeometry: CanvasScene = {
  name: 'fpjs-geometry',
  width: 122,
  height: 110,
  draw(context) {
    context.globalCompositeOperation = 'multiply';
    for (const [color, x, y] of [
      ['#f2f', 40, 40],
      ['#2ff', 80, 40],
      ['#ff2', 60, 80],
    ] as const) {
      context.fillStyle = color;
      context.beginPath();
      context.arc(x, y, 40, 0, Math.PI * 2, true);
      context.closePath();
      context.fill();
    }
    context.fillStyle = '#f9c';
    context.arc(60, 60, 60, 0, Math.PI * 2, true);
    context.arc(60, 60, 20, 0, Math.PI * 2, true);
    context.fill('evenodd');
  },
};

/**
 * Emoji from several Unicode emoji versions (6.1 to 16.0), ZWJ sequences, a skin-tone modifier, a
 * flag (letters on Windows) and text-versus-emoji presentation: reveals the emoji font and version.
 */
const EMOJI = [
  '\u{1F603}', // 😃 E0.6
  '\u{1F984}', // 🦄 E1.0
  '\u{1F9D1}‍\u{1F4BB}', // 🧑‍💻 E12.1 (ZWJ)
  '\u{1FAE0}', // 🫠 E14.0
  '\u{1FAE8}', // 🫨 E15.0
  '\u{1F642}‍↔️', // 🙂‍↔️ E15.1 (ZWJ)
  '\u{1FAE9}', // 🫩 E16.0
  '\u{1F1F0}\u{1F1F7}', // 🇰🇷 flag
  '\u{1F44D}\u{1F3FD}', // 👍🏽 skin tone
  '❤️', // ❤️ emoji presentation
  '☺', // ☺ text presentation by default
  '\u{1F3F3}️‍\u{1F308}', // 🏳️‍🌈 (ZWJ)
].join('');

const emoji: CanvasScene = {
  name: 'emoji',
  width: 320,
  height: 44,
  draw(context) {
    context.textBaseline = 'top';
    context.fillStyle = '#000';
    context.font = '24px sans-serif';
    context.fillText(EMOJI, 2, 8);
  },
};

/**
 * Hangul (modern syllables outside KS X 1001, old Hangul with conjoining jamo) and Han characters
 * whose glyphs differ between Korean, Japanese and Chinese fonts, so the default CJK fallback font
 * (a locale signal) shows up in the pixels.
 */
const hangulCjk: CanvasScene = {
  name: 'hangul-cjk',
  width: 300,
  height: 100,
  draw(context) {
    context.textBaseline = 'alphabetic';
    context.fillStyle = '#1a1a1a';
    context.font = '18px sans-serif';
    context.fillText('눈치 다람쥐 헌 쳇바퀴에 타고파 똠 뷁', 2, 22);
    context.font = '18px serif';
    context.fillText('ᄒᆞᆫ글 옛한글 · 한국어', 2, 46);
    context.font = '18px sans-serif';
    context.fillText('直骨次誤 漢字 汉字 かなカナ', 2, 70);
    context.font = '18px monospace';
    context.fillText('가나다 ABC 0123', 2, 94);
  },
};

/** Scripts that need complex shaping (Arabic, Hebrew, Thai, Indic, Khmer, Myanmar, Tibetan). */
const complexScripts: CanvasScene = {
  name: 'complex-scripts',
  width: 360,
  height: 84,
  draw(context) {
    context.textBaseline = 'alphabetic';
    context.fillStyle = '#202060';
    context.font = '18px sans-serif';
    context.fillText('العربية עברית ภาษาไทย', 2, 24);
    context.fillText('हिन्दी বাংলা தமிழ்', 2, 52);
    context.fillText('ខ្មែរ မြန်မာ བོད་ཡིག', 2, 80);
  },
};

const BLEND_MODES: readonly GlobalCompositeOperation[] = [
  'multiply',
  'screen',
  'overlay',
  'darken',
  'lighten',
  'color-dodge',
  'color-burn',
  'hard-light',
  'soft-light',
  'difference',
  'exclusion',
  'hue',
  'saturation',
  'color',
  'luminosity',
];

/** Gradients, shadow blur, dashed Bézier strokes, all separable and non-separable blend modes. */
const gradientsBlend: CanvasScene = {
  name: 'gradients-blend',
  width: 200,
  height: 100,
  draw(context) {
    const linear = context.createLinearGradient(0, 0, 200, 0);
    linear.addColorStop(0, '#ff6a00');
    linear.addColorStop(0.5, '#ee0979');
    linear.addColorStop(1, '#00c3ff');
    context.fillStyle = linear;
    context.fillRect(0, 0, 200, 100);

    const radial = context.createRadialGradient(60, 50, 5, 60, 50, 45);
    radial.addColorStop(0, 'rgba(255, 255, 255, 0.9)');
    radial.addColorStop(1, 'rgba(0, 0, 0, 0)');
    context.fillStyle = radial;
    context.beginPath();
    context.arc(60, 50, 45, 0, Math.PI * 2);
    context.fill();

    context.shadowBlur = 8;
    context.shadowColor = 'rgba(0, 0, 80, 0.7)';
    context.shadowOffsetX = 3;
    context.shadowOffsetY = 2;
    context.lineWidth = 3;
    context.lineCap = 'round';
    context.lineJoin = 'round';
    context.strokeStyle = '#2b2';
    context.setLineDash([6, 3]);
    context.beginPath();
    context.moveTo(10, 90);
    context.bezierCurveTo(50, 10, 120, 110, 190, 20);
    context.stroke();
    context.setLineDash([]);
    context.beginPath();
    context.moveTo(10, 10);
    context.quadraticCurveTo(100, 95, 190, 60);
    context.stroke();

    context.shadowBlur = 0;
    context.shadowColor = 'rgba(0, 0, 0, 0)';
    context.shadowOffsetX = 0;
    context.shadowOffsetY = 0;
    BLEND_MODES.forEach((mode, index) => {
      context.globalCompositeOperation = mode;
      context.fillStyle = `hsl(${index * 24}, 80%, 55%)`;
      context.fillRect(110 + (index % 5) * 17, 8 + Math.floor(index / 5) * 28, 22, 22);
    });
    context.globalCompositeOperation = 'source-over';
    context.font = 'bold 15px serif';
    context.strokeStyle = '#000';
    context.lineWidth = 1;
    context.strokeText('Nunchi 눈치', 8, 30);
  },
};

/** Known-answer pattern: opaque, axis-aligned, integer rectangles in three colours. */
export const KNOWN_ANSWER = Object.freeze({
  width: 40,
  height: 20,
  background: [255, 0, 0, 255],
  rects: [
    { x: 10, y: 5, width: 20, height: 10, color: [0, 0, 255, 255] },
    { x: 0, y: 0, width: 5, height: 5, color: [0, 128, 0, 255] },
  ],
} as const);

const css = ([r, g, b]: readonly number[]) => `rgb(${r}, ${g}, ${b})`;

/**
 * Pixels are exactly predictable: no anti-aliasing, no blending. Firefox exempts single-colour
 * canvases from randomization, so the pattern uses three colours (IMC '25, CCS '26).
 */
const knownAnswer: CanvasScene = {
  name: 'known-answer',
  width: KNOWN_ANSWER.width,
  height: KNOWN_ANSWER.height,
  draw(context) {
    context.fillStyle = css(KNOWN_ANSWER.background);
    context.fillRect(0, 0, KNOWN_ANSWER.width, KNOWN_ANSWER.height);
    for (const rect of KNOWN_ANSWER.rects) {
      context.fillStyle = css(rect.color);
      context.fillRect(rect.x, rect.y, rect.width, rect.height);
    }
  },
};

/** Expected RGBA of the known-answer pattern at (x, y); later rectangles paint over earlier ones. */
export function knownAnswerPixel(x: number, y: number): readonly number[] {
  let color: readonly number[] = KNOWN_ANSWER.background;
  for (const rect of KNOWN_ANSWER.rects) {
    if (x >= rect.x && x < rect.x + rect.width && y >= rect.y && y < rect.y + rect.height) {
      color = rect.color;
    }
  }
  return color;
}

/** Number of pixels whose RGBA differs from the expected known-answer pattern. */
export function knownAnswerDeviation(rgba: Uint8Array | Uint8ClampedArray): number {
  const { width, height } = KNOWN_ANSWER;
  let differing = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const expected = knownAnswerPixel(x, y);
      const offset = (y * width + x) * 4;
      for (let channel = 0; channel < 4; channel++) {
        if (rgba[offset + channel] !== expected[channel]) {
          differing++;
          break;
        }
      }
    }
  }
  return differing;
}

/** Image scenes in registry order. `winding` is a boolean probe, not an image (see canvas.ts). */
export const CANVAS_SCENES: readonly CanvasScene[] = [
  fpjsText,
  fpjsGeometry,
  emoji,
  hangulCjk,
  complexScripts,
  gradientsBlend,
  knownAnswer,
];
