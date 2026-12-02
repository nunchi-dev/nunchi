import type {
  BitInfo,
  CatalogDocument,
  ControlGroup,
  FontLocalGroup,
  ImageSetGroup,
  MeasureGroup,
  MediaGroup,
  ProbeCatalog,
  SupportsGroup,
} from './types.js';

/** Control bits every probe depends on. */
export const CONTROL_BACKGROUND = 'control.background';
export const CONTROL_FONT = 'control.font';

/** Element id, font family and container name prefixes used in the generated markup. */
const EL = 'ncp';
const FONT = 'ncf';
const BOX = 'ncm';

/**
 * Root box: rendered (background images of `display: none` elements never load) but invisible. It
 * is 1px and clips its content, so its content never reaches the host page's scrollable
 * overflow. The body inside it, `.ncpi`, is wide enough that measured containers are never
 * squeezed.
 */
const ROOT_CSS =
  '.ncp{position:absolute;top:0;left:0;width:1px;height:1px;overflow:hidden;opacity:0;' +
  'pointer-events:none}.ncpi{width:4000px}.ncp i{display:block;width:1px;height:1px;line-height:1}';

export interface GenerateOptions {
  /**
   * Prefix of the load URLs. Empty (the default) gives relative `h/<bit>` URLs, for a stylesheet
   * served at `<prefix><nonce>/<version>/s.css`. Inline styles (mail clients) need the absolute
   * form, e.g. `https://probe.example/cp/<page nonce>/1/`.
   */
  base?: string;
}

export interface GeneratedProbes {
  stylesheet: string;
  html: string;
  bits: BitInfo[];
}

/** Turns a catalog into a stylesheet, the markup its selectors expect and the bit table. */
export function generate(catalog: ProbeCatalog, options: GenerateOptions = {}): GeneratedProbes {
  const base = options.base ?? '';
  const g = new Generator(base);
  for (const group of catalog.groups) {
    switch (group.kind) {
      case 'control':
        g.control(group);
        break;
      case 'media':
      case 'supports':
        g.conditional(group);
        break;
      case 'font-local':
        g.fontLocal(group);
        break;
      case 'image-set':
        g.imageSet(group);
        break;
      case 'container':
        g.measure(group);
        break;
    }
  }
  return g.result();
}

/** The catalog document the server loads (`catalog/<name>.v<version>.json`). */
export function catalogDocument(catalog: ProbeCatalog): CatalogDocument {
  const { stylesheet, html, bits } = generate(catalog);
  return {
    format: 1,
    catalog: catalog.name,
    version: catalog.version,
    generator: '@nunchi/css-probes',
    bits,
    stylesheet,
    html,
  };
}

class Generator {
  private readonly css: string[] = [ROOT_CSS];
  private readonly html: string[] = [];
  private readonly bits: BitInfo[] = [];
  private boxes = 0;

  constructor(private readonly base: string) {}

  result(): GeneratedProbes {
    return {
      stylesheet: this.css.join(''),
      html: `<div class="${EL}" aria-hidden="true"><div class="${EL}i">${this.html.join('')}</div></div>`,
      bits: this.bits,
    };
  }

  private url(bit: number): string {
    return `url(${this.base}h/${bit})`;
  }

  private add(info: Omit<BitInfo, 'bit'>): number {
    const bit = this.bits.length;
    this.bits.push({ bit, ...info });
    return bit;
  }

  control(group: ControlGroup): void {
    for (const c of group.controls) {
      const bit = this.add({
        id: c.id,
        role: 'control',
        kind: 'control',
        group: 'control',
        condition: '',
        onLoad: true,
        control: c.id,
      });
      if (c.mechanism === 'background') {
        this.css.push(`#${EL}${bit}{background-image:${this.url(bit)}}`);
        this.html.push(`<i id="${EL}${bit}"></i>`);
      } else {
        this.css.push(
          `@font-face{font-family:${FONT}${bit};src:${this.url(bit)}}#${EL}${bit}{font-family:${FONT}${bit}}`,
        );
        this.html.push(`<i id="${EL}${bit}">a</i>`);
      }
    }
  }

  conditional(group: MediaGroup | SupportsGroup): void {
    const rule = group.kind === 'media' ? '@media' : '@supports';
    for (const [suffix, condition] of group.conditions) {
      const bit = this.add({
        id: `${group.group}.${suffix}`,
        role: group.role ?? 'probe',
        kind: group.kind,
        group: group.group,
        condition,
        onLoad: true,
        control: CONTROL_BACKGROUND,
      });
      this.css.push(`${rule} ${condition}{#${EL}${bit}{background-image:${this.url(bit)}}}`);
      this.html.push(`<i id="${EL}${bit}"></i>`);
    }
  }

  fontLocal(group: FontLocalGroup): void {
    for (const font of group.fonts) {
      const id = `${group.group}.${font.suffix}`;
      if (font.local.length === 0) throw new Error(`${id}: no local() names`);
      const sources = font.local.map((name) => `local(${cssString(name)})`).join(',');
      const bit = this.add({
        id,
        role: 'probe',
        kind: 'font-local',
        group: group.group,
        condition: sources,
        onLoad: false,
        control: CONTROL_FONT,
      });
      this.css.push(
        `@font-face{font-family:${FONT}${bit};src:${sources},${this.url(bit)}}` +
          `#${EL}${bit}{font-family:${FONT}${bit}}`,
      );
      this.html.push(`<i id="${EL}${bit}">a</i>`);
    }
  }

  imageSet(group: ImageSetGroup): void {
    const bits = group.candidates.map(([suffix, descriptor]) =>
      this.add({
        id: `${group.group}.${suffix}`,
        role: 'probe',
        kind: 'image-set',
        group: group.group,
        condition: descriptor,
        onLoad: true,
        control: CONTROL_BACKGROUND,
      }),
    );
    const candidate = (bit: number, i: number) =>
      `${this.url(bit)} ${group.candidates[i]?.[1] ?? ''}`;
    if (group.mode === 'choice') {
      const el = bits[0] ?? 0;
      this.css.push(`#${EL}${el}{background-image:image-set(${bits.map(candidate).join(',')})}`);
      this.html.push(`<i id="${EL}${el}"></i>`);
      return;
    }
    bits.forEach((bit, i) => {
      this.css.push(`#${EL}${bit}{background-image:image-set(${candidate(bit, i)})}`);
      this.html.push(`<i id="${EL}${bit}"></i>`);
    });
  }

  measure(group: MeasureGroup): void {
    const box = `${BOX}${this.boxes++}`;
    const conditions = group.conditions ?? intervals(group.bounds ?? []);
    this.css.push(`.${box}{container:${box}/inline-size;${group.style}}`);
    const elements: string[] = [];
    for (const [suffix, condition] of conditions) {
      const bit = this.add({
        id: `${group.group}.${suffix}`,
        role: group.role ?? 'probe',
        kind: 'container',
        group: group.group,
        condition,
        onLoad: true,
        control: CONTROL_BACKGROUND,
      });
      this.css.push(
        `@container ${box} ${condition}{#${EL}${bit}{background-image:${this.url(bit)}}}`,
      );
      elements.push(`<i id="${EL}${bit}"></i>`);
    }
    const container = `<div class="${box}">${elements.join('')}</div>`;
    if (group.wrap === undefined && group.wrapStyle === undefined) {
      this.html.push(container);
      return;
    }
    this.css.push(`.${box}w{${group.wrapStyle ?? 'display:inline-block'}}`);
    this.html.push(`<div class="${box}w">${group.wrap ?? ''}${container}</div>`);
  }
}

/** Half-open intervals over the bounds, one condition each: (-inf,b0), [b0,b1), ..., [bn,+inf). */
export function intervals(bounds: number[]): [string, string][] {
  const out: [string, string][] = [];
  bounds.forEach((b, i) => {
    const prev = bounds[i - 1];
    out.push(
      prev === undefined
        ? [`lt-${b}`, `(width < ${b}px)`]
        : [`${prev}-${b}`, `(${prev}px <= width < ${b}px)`],
    );
  });
  const last = bounds[bounds.length - 1];
  if (last !== undefined) out.push([`ge-${last}`, `(width >= ${last}px)`]);
  return out;
}

/** Quotes s as a CSS string. */
export function cssString(s: string): string {
  return `"${s.replace(/[\\"]/g, (c) => `\\${c}`).replace(/\n/g, '\\a ')}"`;
}
