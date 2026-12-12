import { createRequire } from 'node:module';
import { dirname, join, sep } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { renderIconRgba } from '../../src/build/icons.ts';
import { bundledPackages, packageRoot, renderNotices } from '../../src/build/notices.ts';
import { crc32 } from '../../src/build/png.ts';
import { createZip } from '../../src/build/zip.ts';

interface ReadEntry {
  name: string;
  data: Uint8Array;
  method: number;
  date: number;
  mode: number;
}

/** Reads a ZIP through its central directory, as unzip tools do, and checks every CRC. */
function readZip(zip: Uint8Array): ReadEntry[] {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  const end = zip.length - 22;
  expect(view.getUint32(end, true)).toBe(0x06054b50);
  const count = view.getUint16(end + 10, true);
  let at = view.getUint32(end + 16, true);
  const entries: ReadEntry[] = [];
  for (let i = 0; i < count; i++) {
    expect(view.getUint32(at, true)).toBe(0x02014b50);
    const method = view.getUint16(at + 10, true);
    const date = view.getUint16(at + 14, true);
    const crc = view.getUint32(at + 16, true);
    const compressed = view.getUint32(at + 20, true);
    const size = view.getUint32(at + 24, true);
    const nameLength = view.getUint16(at + 28, true);
    const mode = view.getUint32(at + 38, true) >>> 16;
    const local = view.getUint32(at + 42, true);
    const name = new TextDecoder().decode(zip.subarray(at + 46, at + 46 + nameLength));
    expect(view.getUint32(local, true)).toBe(0x04034b50);
    const localNameLength = view.getUint16(local + 26, true);
    const start = local + 30 + localNameLength + view.getUint16(local + 28, true);
    const body = zip.subarray(start, start + compressed);
    const data = method === 8 ? new Uint8Array(inflateRawSync(body)) : body;
    expect(data.length).toBe(size);
    expect(crc32(data)).toBe(crc);
    entries.push({ name, data, method, date, mode });
    at += 46 + nameLength;
  }
  return entries;
}

describe('createZip', () => {
  const text = new TextEncoder().encode('{"manifest_version":3}\n'.repeat(20));
  const tiny = Uint8Array.from([1, 2, 3]);

  it('writes sorted entries that read back with their content', () => {
    const zip = createZip([
      { name: 'popup.js', data: text },
      { name: 'icons/icon-16.png', data: tiny },
      { name: 'manifest.json', data: text },
    ]);
    const entries = readZip(zip);
    expect(entries.map((e) => e.name)).toEqual(['icons/icon-16.png', 'manifest.json', 'popup.js']);
    expect(entries[1]?.data).toEqual(text);
    expect(entries[1]?.method).toBe(8);
    // Deflate would make three bytes larger: they are stored.
    expect(entries[0]?.method).toBe(0);
    expect(entries[0]?.data).toEqual(tiny);
  });

  it('gives the same bytes for the same files in any order, with a fixed date and mode', () => {
    const a = createZip([
      { name: 'b.txt', data: text },
      { name: 'a.txt', data: tiny },
    ]);
    const b = createZip([
      { name: 'a.txt', data: tiny },
      { name: 'b.txt', data: text },
    ]);
    expect(b).toEqual(a);
    for (const entry of readZip(a)) {
      expect(entry.date).toBe(0x21); // 1980-01-01
      expect(entry.mode).toBe(0o100644);
    }
  });

  it('keeps non-ASCII names', () => {
    const [entry] = readZip(createZip([{ name: '_locales/ko/설명.txt', data: tiny }]));
    expect(entry?.name).toBe('_locales/ko/설명.txt');
  });

  it('refuses paths that could leave the archive or collide', () => {
    for (const name of ['', '/etc/passwd', '../x', 'a/../b', 'a//b', 'a\\b', './a']) {
      expect(() => createZip([{ name, data: tiny }])).toThrow(/invalid path/);
    }
    expect(() =>
      createZip([
        { name: 'a', data: tiny },
        { name: 'a', data: text },
      ]),
    ).toThrow(/duplicate/);
  });

  it('refuses as many entries as a ZIP64 archive would need', () => {
    const empty = new Uint8Array(0);
    const entries = (count: number) =>
      Array.from({ length: count }, (_, i) => ({ name: `f${i}`, data: empty }));
    expect(() => createZip(entries(0xffff))).toThrow('too many files');
    expect(readZip(createZip(entries(0xfffe)))).toHaveLength(0xfffe);
  });

  it('writes an empty archive', () => {
    expect(readZip(createZip([]))).toEqual([]);
  });
});

describe('third-party notices', () => {
  it('finds the package of a bundled module, scoped or not', () => {
    const nm = `${sep}repo${sep}node_modules${sep}`;
    expect(packageRoot(`${nm}.pnpm${sep}a@1${sep}node_modules${sep}a${sep}dist${sep}x.js`)).toBe(
      `${nm}.pnpm${sep}a@1${sep}node_modules${sep}a`,
    );
    expect(packageRoot(`${nm}@scope${sep}b${sep}index.js`)).toBe(`${nm}@scope${sep}b`);
    expect(packageRoot(`${sep}repo${sep}packages${sep}extension${sep}src${sep}x.ts`)).toBe(
      undefined,
    );
  });

  it('names each bundled library with its licence, and the Public Suffix List data in tldts', () => {
    // Resolve the real modules, as the bundler sees them.
    const require = createRequire(import.meta.url);
    const tldts = require.resolve('tldts');
    const core = createRequire(tldts).resolve('tldts-core');
    const packages = bundledPackages([
      tldts,
      join(dirname(tldts), 'other.js'),
      core,
      join(import.meta.dirname, 'store.test.ts'),
    ]);
    expect(packages.map((p) => [p.name, p.license])).toEqual([
      ['tldts', 'MIT'],
      ['tldts-core', 'MIT'],
    ]);
    const text = renderNotices(packages);
    expect(text).toContain('Permission is hereby granted');
    expect(text).toContain('Copyright (c) 2017 Thomas Parisot');
    expect(text).toMatch(/Public Suffix List[\s\S]*Mozilla Public License 2\.0/);
    expect(text.match(/Public Suffix List/g)).toHaveLength(1);
  });

  it('says so when nothing third-party is bundled', () => {
    expect(renderNotices([])).toContain('None.');
  });
});

describe('store icon', () => {
  it('leaves a transparent margin around the artwork when inset', () => {
    const size = 128;
    const rgba = renderIconRgba(size, 16 / size);
    const alpha = (x: number, y: number) => rgba[(y * size + x) * 4 + 3];
    for (let i = 0; i < size; i++) {
      for (const [x, y] of [
        [i, 15],
        [15, i],
        [i, 112],
        [112, i],
      ] as const) {
        expect(alpha(x, y)).toBe(0);
      }
    }
    expect(alpha(64, 64)).toBe(255);
  });

  it('draws the same icon as before without an inset', () => {
    expect(renderIconRgba(48, 0)).toEqual(renderIconRgba(48));
  });
});
