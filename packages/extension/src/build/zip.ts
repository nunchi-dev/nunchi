/**
 * Minimal ZIP writer for the store packages. The same files always give the same bytes: entries
 * are sorted by name, every entry carries the same timestamp (1980-01-01 00:00, the earliest a ZIP
 * can hold) and mode (0644), and deflate runs at a fixed level. Store reviewers compare a rebuild
 * against what was uploaded, and a package that changes with the clock cannot be compared.
 */

import { deflateRawSync } from 'node:zlib';
import { crc32 } from './png.ts';

export interface ZipEntry {
  /** Path inside the archive, with forward slashes and no leading slash. */
  name: string;
  data: Uint8Array;
}

const DOS_DATE = (0 << 9) | (1 << 5) | 1; // 1980-01-01
const DOS_TIME = 0;
const VERSION_MADE_BY = (3 << 8) | 20; // Unix, ZIP 2.0
const VERSION_NEEDED = 20;
const UTF8_FLAG = 1 << 11;
const UNIX_FILE_MODE = 0o100644;

function checkName(name: string): void {
  if (
    name === '' ||
    name.startsWith('/') ||
    name.includes('\\') ||
    name.split('/').some((part) => part === '' || part === '.' || part === '..')
  ) {
    throw new Error(`invalid path in archive: ${JSON.stringify(name)}`);
  }
}

export function createZip(entries: readonly ZipEntry[]): Uint8Array {
  // 0xffff entries is the ZIP64 marker in the end record, which this writer does not write.
  if (entries.length >= 0xffff) throw new Error('too many files for a ZIP without ZIP64');
  const sorted = [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const encoder = new TextEncoder();
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  const seen = new Set<string>();
  for (const entry of sorted) {
    checkName(entry.name);
    if (seen.has(entry.name)) throw new Error(`duplicate path in archive: ${entry.name}`);
    seen.add(entry.name);
    const name = encoder.encode(entry.name);
    const deflated = deflateRawSync(entry.data, { level: 9 });
    // Store a file when deflate does not make it smaller (tiny or already compressed files).
    const method = deflated.length < entry.data.length ? 8 : 0;
    const body = method === 8 ? deflated : entry.data;
    const crc = crc32(entry.data);
    if (offset >= 0xffffffff || entry.data.length >= 0xffffffff || body.length >= 0xffffffff) {
      throw new Error('archive too large for a ZIP without ZIP64');
    }

    const local = new Uint8Array(30 + name.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, VERSION_NEEDED, true);
    lv.setUint16(6, UTF8_FLAG, true);
    lv.setUint16(8, method, true);
    lv.setUint16(10, DOS_TIME, true);
    lv.setUint16(12, DOS_DATE, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, body.length, true);
    lv.setUint32(22, entry.data.length, true);
    lv.setUint16(26, name.length, true);
    lv.setUint16(28, 0, true);
    local.set(name, 30);

    const central = new Uint8Array(46 + name.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, VERSION_MADE_BY, true);
    cv.setUint16(6, VERSION_NEEDED, true);
    cv.setUint16(8, UTF8_FLAG, true);
    cv.setUint16(10, method, true);
    cv.setUint16(12, DOS_TIME, true);
    cv.setUint16(14, DOS_DATE, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, body.length, true);
    cv.setUint32(24, entry.data.length, true);
    cv.setUint16(28, name.length, true);
    cv.setUint16(30, 0, true); // extra field length
    cv.setUint16(32, 0, true); // comment length
    cv.setUint16(34, 0, true); // disk number
    cv.setUint16(36, 0, true); // internal attributes
    cv.setUint32(38, (UNIX_FILE_MODE << 16) >>> 0, true);
    cv.setUint32(42, offset, true);
    central.set(name, 46);

    locals.push(local, body);
    centrals.push(central);
    offset += local.length + body.length;
  }
  const centralSize = centrals.reduce((sum, c) => sum + c.length, 0);
  // 0xffffffff in either field means "see the ZIP64 record", which this writer does not write.
  if (offset >= 0xffffffff || centralSize >= 0xffffffff) {
    throw new Error('archive too large for a ZIP without ZIP64');
  }
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, sorted.length, true);
  ev.setUint16(10, sorted.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);

  const out = new Uint8Array(offset + centralSize + end.length);
  let at = 0;
  for (const part of [...locals, ...centrals, end]) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}
