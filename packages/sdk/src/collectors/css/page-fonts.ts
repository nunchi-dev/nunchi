import { attempt } from '../../core/probe.js';
import { asString, readProp } from '../../core/read.js';

/** One name of a font-family list: quoted, or identifiers with CSS escapes. */
const NAME = /"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|((?:\\.|[^,"'\\])+)/g;

/** The names of a font-family list without quotes and escapes (Firefox: `MS Shell Dlg \32 `). */
export function familyNames(list: string): string[] {
  return [...list.matchAll(NAME)]
    .map(([, double, single, plain]) =>
      (double ?? single ?? plain ?? '')
        .trim()
        .replace(/\\(?:([0-9a-f]{1,6})\s?|(.))/gi, (_, hex: string | undefined, char: string) =>
          hex === undefined ? char : String.fromCodePoint(Number.parseInt(hex, 16)),
        ),
    )
    .filter((name) => name !== '');
}

/**
 * Names that hide the font WebKit then looks up among the page's faces too, with the faces it may
 * find: its standard font is Times, and `math` is the math font it was set to.
 */
const HIDDEN = new Map([
  ['-webkit-standard', /^times$/],
  ['math', /math/],
]);

/**
 * The page's own fonts. An @font-face rule (or a script's FontFace) also applies inside shadow
 * trees: a face named like a font of a probe replaces it in the measurement, and laying the probe
 * out downloads a face the page has not used. Such probes are not measured.
 */
export interface PageFonts {
  /** The names in a font-family list that the page declares a face for. */
  matches(fontFamily: string | null): string[];
  /** Whether a probe with this font-family must not be laid out; records the names that match. */
  blocks(fontFamily: string | null): boolean;
  /** The recorded names, as the probes use them; `null` when the page's fonts cannot be read. */
  skipped(): string[] | null;
}

export function readPageFonts(document: Document): PageFonts {
  const declared = attempt(() => {
    const names = new Set<string>();
    document.fonts.forEach((face) => {
      for (const name of familyNames(asString(readProp(face, 'family')) ?? '')) {
        names.add(name.toLowerCase());
      }
    });
    return names;
  });
  const faces = declared.ok ? [...declared.value] : [];
  const skipped = new Set<string>();
  const matches = (fontFamily: string | null) =>
    familyNames(fontFamily ?? '').filter((name) => {
      const key = name.toLowerCase();
      return faces.some((face) => face === key || HIDDEN.get(key)?.test(face));
    });
  return {
    matches,
    blocks(fontFamily) {
      const names = matches(fontFamily);
      for (const name of names) skipped.add(name);
      return names.length > 0;
    },
    skipped: () => (declared.ok ? [...skipped] : null),
  };
}

/**
 * Where the probes of `root` go. Normally into `root` itself; when the page has a face named like
 * the default font, into a block of another font, because every line of inline probes takes its
 * strut from the parent's font and so downloads it. (WebKit also downloads the font when the host
 * changes away from it, so the host keeps it.) Read `defaultFamily` before any layout.
 */
export function probeParent(
  document: Document,
  root: ShadowRoot,
  pageFonts: PageFonts,
  defaultFamily: string | null,
): ShadowRoot | HTMLElement {
  if (pageFonts.matches(defaultFamily).length === 0) return root;
  const parent = document.createElement('div');
  parent.style.fontFamily = 'sans-serif';
  root.appendChild(parent);
  return parent;
}
