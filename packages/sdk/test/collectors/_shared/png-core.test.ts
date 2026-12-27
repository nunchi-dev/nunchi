import { describe, expect, it } from 'vitest';
import { PngCores, pngCore } from '../../../src/collectors/_shared/pngCore.js';
import { sha256Hex } from '../../../src/collectors/_shared/sha256.js';

const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** A chunk as PNG lays it out: length, type, data and four CRC bytes (not checked here). */
function chunk(type: string, data: number[], crc = [1, 2, 3, 4]): number[] {
  const length = data.length;
  return [
    (length >>> 24) & 0xff,
    (length >>> 16) & 0xff,
    (length >>> 8) & 0xff,
    length & 0xff,
    ...[...type].map((c) => c.charCodeAt(0)),
    ...data,
    ...crc,
  ];
}

const IHDR = chunk('IHDR', [0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0]);
const IDAT = chunk('IDAT', [0x78, 0x9c, 0x63, 0x60, 0x00, 0x00]);
const IEND = chunk('IEND', []);

const png = (...chunks: number[][]) => new Uint8Array([...SIGNATURE, ...chunks.flat()]);

describe('pngCore', () => {
  it('hashes the critical chunks and names the ancillary ones it left out', async () => {
    const plain = png(IHDR, IDAT, IEND);
    // Firefox's canvas randomization: a deBG chunk whose 16 bytes change with session and site.
    const sessionA = png(
      IHDR,
      IDAT,
      chunk(
        'deBG',
        [...'0123456789abcdef'].map((c) => c.charCodeAt(0)),
      ),
      IEND,
    );
    const sessionB = png(
      IHDR,
      IDAT,
      chunk(
        'deBG',
        [...'fedcba9876543210'].map((c) => c.charCodeAt(0)),
      ),
      IEND,
    );
    const expected = await sha256Hex(plain);
    expect(await pngCore(plain)).toEqual({ sha256: expected, extraChunks: [] });
    expect(await pngCore(sessionA)).toEqual({ sha256: expected, extraChunks: ['deBG'] });
    expect(await pngCore(sessionB)).toEqual({ sha256: expected, extraChunks: ['deBG'] });
    // Standard ancillary chunks go too, in file order.
    const tagged = png(
      IHDR,
      chunk('sRGB', [0]),
      chunk('pHYs', [0, 0, 0, 1, 0, 0, 0, 1, 0]),
      IDAT,
      IEND,
    );
    expect(await pngCore(tagged)).toEqual({ sha256: expected, extraChunks: ['sRGB', 'pHYs'] });
  });

  it('says nothing about bytes that are not a PNG whose chunks all fit', async () => {
    expect(await pngCore(new Uint8Array([1, 2, 3]))).toBeNull();
    expect(await pngCore(png(IHDR, IDAT))).toBeNull(); // no IEND
    const cut = png(IHDR, IDAT, IEND);
    expect(await pngCore(cut.subarray(0, cut.length - 6))).toBeNull();
  });

  it('lists one entry per variant that names a PNG, in the variants order', async () => {
    const cores = new PngCores();
    const firefox = png(IHDR, IDAT, chunk('deBG', [0x41]), IEND);
    await cores.add('a'.repeat(64), firefox);
    await cores.add('b'.repeat(64), new Uint8Array([0]));
    const core = await pngCore(firefox);
    expect(
      cores.entries([
        { name: 'fpjs-text', pngSha256: 'a'.repeat(64) },
        { name: 'thumbmark' },
        { name: 'clientjs', pngSha256: null },
        { name: 'emoji', pngSha256: 'b'.repeat(64) },
      ]),
    ).toEqual([
      { name: 'fpjs-text', sha256: core?.sha256, extraChunks: ['deBG'] },
      { name: 'emoji', sha256: null, extraChunks: null },
    ]);
  });
});
