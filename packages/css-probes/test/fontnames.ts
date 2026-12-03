import { closeSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { FontProbe } from '../src/types.js';

/**
 * Names of one installed face as local() can match them: the full name (name ID 4) and the
 * PostScript name (name ID 6), plus the full and PostScript names of a variable font's named
 * instances (fvar), in every language the font carries.
 */
export interface InstalledFace {
  file: string;
  /** Family names (name IDs 1 and 16). */
  families: string[];
  /** Full and PostScript names, as local() matches them. */
  names: string[];
  /** The font's own full and PostScript names (name IDs 4 and 6), without instance names. */
  tableNames: string[];
  /**
   * A variable font (fvar). Platform font APIs name its instances from the STAT table, which this
   * reader does not model, so its instance names are incomplete.
   */
  variable: boolean;
}

/** Font directories of the current platform (system and user). */
export function fontDirectories(): string[] {
  const home = homedir();
  switch (process.platform) {
    case 'win32': {
      const windir = process.env.WINDIR ?? 'C:\\Windows';
      const local = process.env.LOCALAPPDATA;
      return [
        join(windir, 'Fonts'),
        ...(local ? [join(local, 'Microsoft', 'Windows', 'Fonts')] : []),
      ];
    }
    case 'darwin':
      return [
        '/System/Library/Fonts',
        '/Library/Fonts',
        join(home, 'Library', 'Fonts'),
        // System fonts that ship as assets (some CJK families on recent macOS).
        ...assetFontDirectories('/System/Library/AssetsV2'),
        // Fonts the system keeps for its own UI, which CoreText still matches by name: macOS 15
        // ships PingFang only there (PingFangUI.ttc).
        '/System/Library/PrivateFrameworks/FontServices.framework/Versions/A/Resources/Reserved',
      ];
    default:
      return [
        '/usr/share/fonts',
        '/usr/local/share/fonts',
        join(home, '.fonts'),
        join(home, '.local', 'share', 'fonts'),
      ];
  }
}

/** The font asset folders (`com_apple_MobileAsset_Font*`) under a macOS assets directory. */
function assetFontDirectories(root: string): string[] {
  try {
    return readdirSync(root)
      .filter((d) => d.startsWith('com_apple_MobileAsset_Font'))
      .map((d) => join(root, d));
  } catch {
    return [];
  }
}

/** What the installed name tables say about one font probe. */
export type FamilyCheck =
  /** A static face of the family carries one of the probe's local() names. */
  | { status: 'match' }
  /** The family has static faces, and none of them carries any of the probe's local() names. */
  | { status: 'mismatch'; names: string[] }
  /**
   * The family is installed only as variable fonts, and one of the probe's local() names is a
   * font's own full or PostScript name. The names of its instances, which platforms derive from
   * the STAT table, are left to the browser checks.
   */
  | { status: 'variable-only' }
  /**
   * The family is installed only as variable fonts, and none of the probe's local() names is a
   * font's own full or PostScript name. Firefox matches a variable font by those names once a page
   * has used its family (review round 3, css-probes-1), so the probe would read the font as
   * missing there.
   */
  | { status: 'variable-mismatch'; names: string[] }
  /** No face of the family is installed. */
  | { status: 'missing' };

/** Checks a probe's local() names against the installed faces of its family. */
export function checkFamily(
  probe: Pick<FontProbe, 'family' | 'local'>,
  faces: InstalledFace[],
): FamilyCheck {
  const lower = (s: string) => s.toLowerCase();
  const family = faces.filter((f) => f.families.some((x) => lower(x) === lower(probe.family)));
  if (family.length === 0) return { status: 'missing' };
  const fixed = family.filter((f) => !f.variable);
  if (fixed.length === 0) {
    const own = new Set(family.flatMap((f) => f.tableNames.map(lower)));
    return probe.local.some((n) => own.has(lower(n)))
      ? { status: 'variable-only' }
      : { status: 'variable-mismatch', names: [...own] };
  }
  const names = new Set(fixed.flatMap((f) => f.names.map(lower)));
  return probe.local.some((n) => names.has(lower(n)))
    ? { status: 'match' }
    : { status: 'mismatch', names: [...names] };
}

/** The faces of the fonts found, and the font files that could not be read. */
export interface FontScan {
  faces: InstalledFace[];
  unreadable: string[];
}

/** Reads the name tables of every OpenType file under dirs (recursively). */
export function installedFaces(dirs = fontDirectories()): InstalledFace[] {
  return scanFonts(dirs).faces;
}

/** Like installedFaces, and reports the files that failed to read (a font in use, say). */
export function scanFonts(dirs = fontDirectories()): FontScan {
  const faces: InstalledFace[] = [];
  const unreadable: string[] = [];
  const read = (path: string) => {
    for (let attempt = 0; ; attempt++) {
      try {
        faces.push(...readFaces(path));
        return;
      } catch (e) {
        // Parse errors (not an OpenType file) carry no code; I/O errors do and may pass.
        if ((e as NodeJS.ErrnoException).code === undefined) return;
        if (attempt === 2) {
          unreadable.push(path);
          return;
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
      }
    }
  };
  const walk = (dir: string, depth: number) => {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const e of entries) {
      const path = join(dir, e);
      let isDir = false;
      try {
        isDir = statSync(path).isDirectory();
      } catch {
        continue;
      }
      if (isDir) {
        if (depth < 4) walk(path, depth + 1);
      } else if (/\.(ttf|otf|ttc|otc)$/i.test(e)) {
        read(path);
      }
    }
  };
  for (const d of dirs) walk(d, 0);
  return { faces, unreadable };
}

class Reader {
  readonly path: string;
  private readonly fd: number;
  constructor(path: string) {
    this.path = path;
    this.fd = openSync(path, 'r');
  }
  close() {
    closeSync(this.fd);
  }
  bytes(offset: number, length: number): Buffer {
    const b = Buffer.alloc(length);
    const n = readSync(this.fd, b, 0, length, offset);
    if (n !== length) throw new Error(`${this.path}: short read at ${offset}`);
    return b;
  }
}

function readFaces(path: string): InstalledFace[] {
  const r = new Reader(path);
  try {
    const head = r.bytes(0, 12);
    let offsets = [0];
    if (head.toString('latin1', 0, 4) === 'ttcf') {
      const n = head.readUInt32BE(8);
      const table = r.bytes(12, 4 * n);
      offsets = Array.from({ length: n }, (_, i) => table.readUInt32BE(4 * i));
    }
    return offsets.map((o) => readFace(r, o));
  } finally {
    r.close();
  }
}

function readFace(r: Reader, offset: number): InstalledFace {
  const numTables = r.bytes(offset + 4, 2).readUInt16BE(0);
  const dir = r.bytes(offset + 12, 16 * numTables);
  const tables = new Map<string, { offset: number; length: number }>();
  for (let i = 0; i < numTables; i++) {
    tables.set(dir.toString('latin1', 16 * i, 16 * i + 4), {
      offset: dir.readUInt32BE(16 * i + 8),
      length: dir.readUInt32BE(16 * i + 12),
    });
  }
  const nameTable = tables.get('name');
  if (!nameTable) throw new Error('no name table');
  const strings = nameStrings(r.bytes(nameTable.offset, nameTable.length));
  const get = (id: number) => strings.get(id) ?? [];
  const families = [...new Set([...get(16), ...get(1)])];
  const tableNames = [...new Set([...get(4), ...get(6)])];
  const names = new Set(tableNames);
  const fvar = tables.get('fvar');
  if (fvar) {
    const t = r.bytes(fvar.offset, fvar.length);
    const axesOffset = t.readUInt16BE(4);
    const axisCount = t.readUInt16BE(8);
    const axisSize = t.readUInt16BE(10);
    const instanceCount = t.readUInt16BE(12);
    const instanceSize = t.readUInt16BE(14);
    const base = axesOffset + axisCount * axisSize;
    for (let i = 0; i < instanceCount; i++) {
      const at = base + i * instanceSize;
      for (const sub of get(t.readUInt16BE(at))) {
        for (const fam of families) {
          names.add(`${fam} ${sub}`);
          if (/^regular$/i.test(sub)) names.add(fam);
        }
      }
      if (instanceSize >= 4 + 4 * axisCount + 2) {
        for (const ps of get(t.readUInt16BE(at + 4 + 4 * axisCount))) names.add(ps);
      }
    }
  }
  return { file: r.path, families, names: [...names], tableNames, variable: fvar !== undefined };
}

/** Decodes the name records of a `name` table, by name ID, in every language. */
function nameStrings(t: Buffer): Map<number, string[]> {
  const count = t.readUInt16BE(2);
  const storage = t.readUInt16BE(4);
  const out = new Map<number, Set<string>>();
  for (let i = 0; i < count; i++) {
    const rec = 6 + 12 * i;
    const platform = t.readUInt16BE(rec);
    const nameID = t.readUInt16BE(rec + 6);
    const length = t.readUInt16BE(rec + 8);
    const start = storage + t.readUInt16BE(rec + 10);
    const raw = t.subarray(start, start + length);
    let s: string;
    if (platform === 0 || platform === 3) {
      s = Buffer.from(raw.subarray(0, raw.length & ~1))
        .swap16()
        .toString('utf16le');
    } else if (platform === 1) {
      s = raw.toString('latin1');
    } else {
      continue;
    }
    s = s.replace(/\0/g, '').trim();
    if (s === '') continue;
    const set = out.get(nameID) ?? new Set<string>();
    set.add(s);
    out.set(nameID, set);
  }
  return new Map([...out].map(([k, v]) => [k, [...v]]));
}
