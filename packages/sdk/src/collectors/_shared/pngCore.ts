import { sha256Hex } from './sha256.js';

/** The part of a PNG every decoder must read, and what was left out of it. */
export interface PngCore {
  /**
   * Lowercase hex SHA-256 of the PNG with only its critical chunks (IHDR, PLTE, IDAT, IEND), each
   * kept byte for byte with its CRC: the image without the ancillary chunks a browser may add.
   */
  readonly sha256: string;
  /** Types of the ancillary chunks left out, in file order (Firefox: `deBG`). */
  readonly extraChunks: readonly string[];
}

const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/**
 * {@link PngCore} of `png`, or `null` when the bytes are not a PNG whose chunks all fit (then
 * nothing is said about them). A chunk is ancillary when bit 5 of its type's first byte is set
 * (a lowercase first letter, PNG §5.4). Firefox's canvas randomization adds a `deBG` chunk whose
 * value changes with the session and the site while the pixels stay the same. Every ancillary
 * chunk is left out, also those that change how the pixels are read (tRNS, gAMA, iCCP): a change
 * of their values keeps the core. Browsers write those chunks with fixed values, and their names
 * are listed in `extraChunks`.
 */
export async function pngCore(png: Uint8Array): Promise<PngCore | null> {
  if (png.byteLength < SIGNATURE.length || SIGNATURE.some((byte, i) => png[i] !== byte)) {
    return null;
  }
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  const kept: Uint8Array[] = [png.subarray(0, SIGNATURE.length)];
  const extraChunks: string[] = [];
  let offset = SIGNATURE.length;
  let ended = false;
  while (offset < png.byteLength) {
    if (offset + 12 > png.byteLength) return null;
    const length = view.getUint32(offset);
    const end = offset + 12 + length;
    if (end > png.byteLength) return null;
    const type = String.fromCharCode(...png.subarray(offset + 4, offset + 8));
    const ancillary = ((png[offset + 4] ?? 0) & 0x20) !== 0;
    if (ancillary) extraChunks.push(type);
    else kept.push(png.subarray(offset, end));
    offset = end;
    if (type === 'IEND') {
      ended = true;
      break;
    }
  }
  if (!ended) return null;
  const size = kept.reduce((sum, part) => sum + part.byteLength, 0);
  const core = new Uint8Array(size);
  let at = 0;
  for (const part of kept) {
    core.set(part, at);
    at += part.byteLength;
  }
  return { sha256: await sha256Hex(core), extraChunks };
}

/** One entry of a raw record's `pngCore` list: the image of a variant that emitted a PNG. */
export interface PngCoreEntry {
  readonly name: string;
  /** {@link PngCore.sha256}, or null when the variant's PNG could not be read as chunks. */
  readonly sha256: string | null;
  readonly extraChunks: readonly string[] | null;
}

/**
 * The cores of the PNGs one record emitted, by the PNG's own SHA-256 (its blob ref), so the
 * collectors that emit them need not thread the names through.
 */
export class PngCores {
  private readonly cores = new Map<string, PngCore | null>();

  async add(pngSha256: string, png: Uint8Array): Promise<void> {
    if (!this.cores.has(pngSha256)) this.cores.set(pngSha256, await pngCore(png));
  }

  /**
   * One entry per variant that names a PNG (`pngSha256` not null), in the variants' order.
   */
  entries(
    variants: readonly { readonly name: string; readonly pngSha256?: string | null }[],
  ): PngCoreEntry[] {
    const out: PngCoreEntry[] = [];
    for (const variant of variants) {
      if (typeof variant.pngSha256 !== 'string') continue;
      const core = this.cores.get(variant.pngSha256) ?? null;
      out.push({
        name: variant.name,
        sha256: core?.sha256 ?? null,
        extraChunks: core ? [...core.extraChunks] : null,
      });
    }
    return out;
  }
}
