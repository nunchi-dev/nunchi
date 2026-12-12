/**
 * The extension icon, drawn at build time: an open eye (an amber iris in a white almond) on a
 * dark rounded square. Rendered with 4×4 supersampling so it stays legible at 16 px.
 */

import { encodePng } from './png.ts';

type Rgb = [number, number, number];

const BACKGROUND: Rgb = [0x1f, 0x29, 0x37];
const SCLERA: Rgb = [0xf9, 0xfa, 0xfb];
const IRIS: Rgb = [0xf5, 0x9e, 0x0b];
const PUPIL: Rgb = [0x11, 0x18, 0x27];
const SAMPLES = 4;

/** Colour at a point in the unit square, or undefined outside the icon. */
function shade(x: number, y: number): Rgb | undefined {
  // Rounded square, corner radius 0.22.
  const r = 0.22;
  const dx = Math.max(Math.abs(x - 0.5) - (0.5 - r), 0);
  const dy = Math.max(Math.abs(y - 0.5) - (0.5 - r), 0);
  if (dx * dx + dy * dy > r * r) return undefined;
  // Almond: intersection of two circles, 0.84 wide and 0.48 tall.
  const halfWidth = 0.42;
  const halfHeight = 0.24;
  const radius = (halfWidth * halfWidth + halfHeight * halfHeight) / (2 * halfHeight);
  const offset = radius - halfHeight;
  const ex = x - 0.5;
  const ey = y - 0.5;
  const inAlmond =
    ex * ex + (ey - offset) ** 2 <= radius * radius &&
    ex * ex + (ey + offset) ** 2 <= radius * radius;
  if (!inAlmond) return BACKGROUND;
  const d = Math.hypot(ex, ey);
  if (d <= 0.075) return PUPIL;
  if (d <= 0.17) return IRIS;
  return SCLERA;
}

/**
 * RGBA pixels of the icon at `size`. `inset` leaves that share of the size transparent on every
 * side, as the Chrome Web Store asks of its 128 px image (96 px of artwork, 16 px of margin).
 */
export function renderIconRgba(size: number, inset = 0): Uint8Array {
  const scale = 1 - 2 * inset;
  const rgba = new Uint8Array(size * size * 4);
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let red = 0;
      let green = 0;
      let blue = 0;
      let covered = 0;
      for (let sy = 0; sy < SAMPLES; sy++) {
        for (let sx = 0; sx < SAMPLES; sx++) {
          const x = ((px + (sx + 0.5) / SAMPLES) / size - inset) / scale;
          const y = ((py + (sy + 0.5) / SAMPLES) / size - inset) / scale;
          const colour = x < 0 || x > 1 || y < 0 || y > 1 ? undefined : shade(x, y);
          if (!colour) continue;
          red += colour[0];
          green += colour[1];
          blue += colour[2];
          covered += 1;
        }
      }
      const i = (py * size + px) * 4;
      if (covered > 0) {
        rgba[i] = Math.round(red / covered);
        rgba[i + 1] = Math.round(green / covered);
        rgba[i + 2] = Math.round(blue / covered);
      }
      rgba[i + 3] = Math.round((covered / (SAMPLES * SAMPLES)) * 255);
    }
  }
  return rgba;
}

export function renderIconPng(size: number, inset = 0): Uint8Array {
  return encodePng(size, size, renderIconRgba(size, inset));
}
