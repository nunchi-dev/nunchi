import { deflateSync } from 'node:zlib';
import type { OsFamily } from '../data/model.js';
import { bucketFloor, CARD_HEIGHT, CARD_WIDTH, type ShareCard } from './card.js';

// Build-time renderer for the Open Graph images (Node only). Link previews need PNG, and crawlers
// do not run scripts, so every card is pre-rendered. To stay free of native or font dependencies
// the image is language-neutral (digits, Latin capitals, the brand mark) and drawn here with a
// small monoline stroke font, an anti-aliased rasterizer and a PNG encoder. Output is
// deterministic for a given card.

type Point = readonly [number, number];
type Polyline = readonly Point[];
interface Glyph {
  readonly width: number;
  readonly strokes: readonly Polyline[];
}
type Rgb = readonly [number, number, number];

/** Points along an elliptical arc; angles in degrees, y pointing down. */
function arc(cx: number, cy: number, rx: number, ry: number, from: number, to: number): Point[] {
  const steps = Math.max(8, Math.ceil(Math.abs(to - from) / 8));
  const points: Point[] = [];
  for (let i = 0; i <= steps; i++) {
    const angle = ((from + ((to - from) * i) / steps) * Math.PI) / 180;
    points.push([cx + rx * Math.cos(angle), cy + ry * Math.sin(angle)]);
  }
  return points;
}

const glyph = (width: number, ...strokes: Polyline[]): Glyph => ({ width, strokes });

// Cap height 10 units, y = 0 at the cap line and 10 at the baseline.
// biome-ignore format: a glyph table reads best with one glyph per line
const GLYPHS: Readonly<Record<string, Glyph>> = {
  A: glyph(7, [[0, 10], [3.5, 0], [7, 10]], [[1.3, 6.4], [5.7, 6.4]]),
  B: glyph(6, [[0, 0], [0, 10]], [[0, 0], [3.3, 0], ...arc(3.3, 2.5, 2.5, 2.5, -90, 90), [0, 5]], [[0, 5], [3.5, 5], ...arc(3.5, 7.5, 2.5, 2.5, -90, 90), [0, 10]]),
  C: glyph(6.5, arc(3.6, 5, 3.6, 5, -45, -315)),
  D: glyph(6.5, [[0, 0], [0, 10]], [[0, 0], [2, 0], ...arc(2, 5, 4.5, 5, -90, 90), [0, 10]]),
  E: glyph(5.5, [[5.5, 0], [0, 0], [0, 10], [5.5, 10]], [[0, 5], [4.6, 5]]),
  F: glyph(5.5, [[5.5, 0], [0, 0], [0, 10]], [[0, 5], [4.6, 5]]),
  G: glyph(7, [...arc(3.7, 5, 3.7, 5, -45, -360), [4, 5]]),
  H: glyph(6, [[0, 0], [0, 10]], [[6, 0], [6, 10]], [[0, 5], [6, 5]]),
  I: glyph(0, [[0, 0], [0, 10]]),
  J: glyph(5, [[5, 0], [5, 7.4], ...arc(2.5, 7.4, 2.5, 2.6, 0, 180)]),
  K: glyph(6, [[0, 0], [0, 10]], [[6, 0], [0, 6.2]], [[2.1, 4.3], [6, 10]]),
  L: glyph(5, [[0, 0], [0, 10], [5, 10]]),
  M: glyph(8, [[0, 10], [0, 0], [4, 7], [8, 0], [8, 10]]),
  N: glyph(6.5, [[0, 10], [0, 0], [6.5, 10], [6.5, 0]]),
  O: glyph(7.6, arc(3.8, 5, 3.8, 5, 0, 360)),
  P: glyph(6, [[0, 10], [0, 0], [3.3, 0], ...arc(3.3, 2.75, 2.7, 2.75, -90, 90), [0, 5.5]]),
  Q: glyph(7.6, arc(3.8, 5, 3.8, 5, 0, 360), [[4.6, 7.2], [7.6, 10.4]]),
  R: glyph(6, [[0, 10], [0, 0], [3.3, 0], ...arc(3.3, 2.75, 2.7, 2.75, -90, 90), [0, 5.5]], [[3, 5.5], [6, 10]]),
  S: glyph(6, [...arc(3, 2.5, 2.9, 2.5, -25, -270), ...arc(3, 7.5, 3, 2.5, -90, 155)]),
  T: glyph(6, [[0, 0], [6, 0]], [[3, 0], [3, 10]]),
  U: glyph(6, [[0, 0], [0, 7], ...arc(3, 7, 3, 3, 180, 0), [6, 0]]),
  V: glyph(7, [[0, 0], [3.5, 10], [7, 0]]),
  W: glyph(9, [[0, 0], [2.25, 10], [4.5, 2.5], [6.75, 10], [9, 0]]),
  X: glyph(6.5, [[0, 0], [6.5, 10]], [[6.5, 0], [0, 10]]),
  Y: glyph(6.5, [[0, 0], [3.25, 5], [6.5, 0]], [[3.25, 5], [3.25, 10]]),
  Z: glyph(6, [[0, 0], [6, 0], [0, 10], [6, 10]]),
  '0': glyph(6, arc(3, 5, 3, 5, 0, 360)),
  '1': glyph(4, [[0.6, 2.2], [3, 0], [3, 10]]),
  '2': glyph(6, [...arc(3, 3, 3, 3, -165, 25), [0, 10], [6, 10]]),
  '3': glyph(6, arc(3, 2.6, 2.8, 2.6, -155, 90), arc(3, 7.4, 3, 2.6, -90, 155)),
  '4': glyph(6, [[4.6, 10], [4.6, 0], [0, 7], [6, 7]]),
  '5': glyph(6, [[5.6, 0], [1, 0], [0.5, 4.5], ...arc(3, 6.8, 3, 3.2, -128, 150)]),
  '6': glyph(6, arc(3, 6.9, 3, 3.1, 0, 360), arc(5.2, 6.9, 5.2, 6.9, -100, -180)),
  '7': glyph(6, [[0, 0], [6, 0], [2, 10]]),
  '8': glyph(6, arc(3, 2.6, 2.6, 2.6, 0, 360), arc(3, 7.4, 3, 2.6, 0, 360)),
  '9': glyph(6, arc(3, 3.1, 3, 3.1, 0, 360), arc(0.8, 3.1, 5.2, 6.9, 0, 80)),
  '+': glyph(6, [[3, 2.5], [3, 8.5]], [[0, 5.5], [6, 5.5]]),
  ',': glyph(1, [[1, 9.2], [0.2, 11.6]]),
  '/': glyph(5, [[5, -0.5], [0, 10.5]]),
  '<': glyph(5.5, [[5.5, 2], [0, 5.5], [5.5, 9]]),
  ' ': glyph(2.5),
};

const SPACING = 2.6;

function textWidth(text: string): number {
  const glyphs = [...text].map((c) => GLYPHS[c]);
  return (
    glyphs.reduce((sum, g) => sum + (g?.width ?? 0), 0) + SPACING * Math.max(0, glyphs.length - 1)
  );
}

class Raster {
  readonly data: Uint8Array;
  private readonly mask: Float32Array;

  constructor(
    readonly width: number,
    readonly height: number,
    background: Rgb,
  ) {
    this.data = new Uint8Array(width * height * 3);
    this.mask = new Float32Array(width * height);
    for (let i = 0; i < width * height; i++) this.data.set(background, i * 3);
  }

  private blend(index: number, color: Rgb, alpha: number): void {
    const o = index * 3;
    for (let c = 0; c < 3; c++) {
      const base = this.data[o + c] ?? 0;
      this.data[o + c] = Math.round(base + ((color[c] ?? 0) - base) * alpha);
    }
  }

  /** Anti-aliased disc (or ring when `ring` is set to its stroke width). */
  circle(cx: number, cy: number, r: number, color: Rgb, ring = 0): void {
    const reach = r + ring / 2 + 1;
    for (
      let y = Math.max(0, Math.floor(cy - reach));
      y < Math.min(this.height, Math.ceil(cy + reach));
      y++
    ) {
      for (
        let x = Math.max(0, Math.floor(cx - reach));
        x < Math.min(this.width, Math.ceil(cx + reach));
        x++
      ) {
        const d = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
        const coverage = ring > 0 ? ring / 2 + 0.5 - Math.abs(d - r) : r + 0.5 - d;
        if (coverage > 0) this.blend(y * this.width + x, color, Math.min(1, coverage));
      }
    }
  }

  /** Round-capped strokes; overlapping strokes of one call are blended once. */
  strokes(polylines: readonly Polyline[], strokeWidth: number, color: Rgb): void {
    const hw = strokeWidth / 2;
    let minX = this.width;
    let minY = this.height;
    let maxX = 0;
    let maxY = 0;
    for (const line of polylines) {
      for (let s = 0; s < Math.max(1, line.length - 1); s++) {
        const a = line[s];
        const b = line[s + 1] ?? a;
        if (!a || !b) continue;
        const x0 = Math.max(0, Math.floor(Math.min(a[0], b[0]) - hw - 1));
        const x1 = Math.min(this.width - 1, Math.ceil(Math.max(a[0], b[0]) + hw + 1));
        const y0 = Math.max(0, Math.floor(Math.min(a[1], b[1]) - hw - 1));
        const y1 = Math.min(this.height - 1, Math.ceil(Math.max(a[1], b[1]) + hw + 1));
        minX = Math.min(minX, x0);
        minY = Math.min(minY, y0);
        maxX = Math.max(maxX, x1);
        maxY = Math.max(maxY, y1);
        const dx = b[0] - a[0];
        const dy = b[1] - a[1];
        const length2 = dx * dx + dy * dy;
        for (let y = y0; y <= y1; y++) {
          for (let x = x0; x <= x1; x++) {
            const px = x + 0.5 - a[0];
            const py = y + 0.5 - a[1];
            const t = length2 === 0 ? 0 : Math.max(0, Math.min(1, (px * dx + py * dy) / length2));
            const coverage = hw + 0.5 - Math.hypot(px - t * dx, py - t * dy);
            const index = y * this.width + x;
            if (coverage > (this.mask[index] ?? 0)) this.mask[index] = Math.min(1, coverage);
          }
        }
      }
    }
    for (let y = minY; y <= maxY; y++) {
      for (let x = minX; x <= maxX; x++) {
        const index = y * this.width + x;
        const alpha = this.mask[index] ?? 0;
        if (alpha > 0) {
          this.blend(index, color, alpha);
          this.mask[index] = 0;
        }
      }
    }
  }

  /** Draws text with its baseline at `baseline`; `cap` is the capital height in pixels. */
  text(text: string, x: number, baseline: number, cap: number, color: Rgb): number {
    const scale = cap / 10;
    const top = baseline - cap;
    const lines: Polyline[] = [];
    let cursor = x;
    for (const character of text) {
      const g = GLYPHS[character];
      if (!g) throw new Error(`no glyph for ${JSON.stringify(character)}`);
      for (const stroke of g.strokes)
        lines.push(stroke.map(([gx, gy]) => [cursor + gx * scale, top + gy * scale] as const));
      cursor += (g.width + SPACING) * scale;
    }
    this.strokes(lines, Math.max(2, cap * 0.13), color);
    return cursor - SPACING * scale;
  }

  png(): Uint8Array {
    const stride = this.width * 3 + 1;
    const raw = new Uint8Array(stride * this.height);
    for (let y = 0; y < this.height; y++) {
      raw[y * stride] = 0;
      raw.set(this.data.subarray(y * this.width * 3, (y + 1) * this.width * 3), y * stride + 1);
    }
    const header = new Uint8Array(13);
    const view = new DataView(header.buffer);
    view.setUint32(0, this.width);
    view.setUint32(4, this.height);
    header.set([8, 2, 0, 0, 0], 8);
    return concat([
      Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a),
      chunk('IHDR', header),
      chunk('IDAT', new Uint8Array(deflateSync(raw, { level: 9 }))),
      chunk('IEND', new Uint8Array(0)),
    ]);
  }
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = (CRC_TABLE[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

const BACKGROUND: Rgb = [16, 19, 26];
const ACCENT: Rgb = [57, 135, 229];
const DOT: Rgb = [44, 51, 64];
const WHITE: Rgb = [255, 255, 255];
const INK: Rgb = [240, 239, 236];
const MUTED: Rgb = [154, 163, 178];

const OS_LABEL: Readonly<Record<OsFamily, string>> = {
  windows: 'WINDOWS',
  macos: 'MACOS',
  linux: 'LINUX',
  android: 'ANDROID',
  ios: 'IOS',
  ipados: 'IPADOS',
  chromeos: 'CHROMEOS',
  other: 'OTHER',
};

function withCommas(value: number): string {
  return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/** The language-neutral headline of a card, for example `1/10,000+`. */
export function ogHeadline(card: ShareCard): string {
  const floor = bucketFloor(card.bucket);
  return floor === 1 ? '1/<10' : `1/${withCommas(floor)}+`;
}

/** Renders the Open Graph PNG of a card; `null` renders the site's default image. */
export function renderOgPng(card: ShareCard | null): Uint8Array {
  const raster = new Raster(CARD_WIDTH, CARD_HEIGHT, BACKGROUND);
  raster.circle(92, 92, 16, ACCENT, 5);
  raster.circle(92, 92, 6.5, ACCENT);
  raster.text('NUNCHI', 130, 105, 26, INK);
  for (let i = 0; i < 100; i++) {
    const lit = i === 44;
    raster.circle(
      912 + (i % 10) * 24,
      72 + Math.floor(i / 10) * 24,
      lit ? 9 : 6,
      lit ? ACCENT : DOT,
    );
  }
  const headline = card ? ogHeadline(card) : 'NUNCHI';
  const subline = card ? OS_LABEL[card.os] : 'WHAT SITES SEE';
  const cap = Math.min(118, ((CARD_WIDTH - 144) / textWidth(headline)) * 10);
  raster.text(headline, 72, 440, cap, WHITE);
  raster.text(subline, 74, 530, 40, MUTED);
  return raster.png();
}
