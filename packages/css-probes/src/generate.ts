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
/** Control bit of the probe frame (see `MeasureGroup.frame`): the frame applied the stylesheet. */
export const CONTROL_FRAME = 'control.frame';

/**
 * Stands for the stylesheet URL in the markup of the probe frame, an `<iframe srcdoc>` that links
 * the stylesheet again. A page that embeds the markup replaces every occurrence with the URL of the
 * stylesheet it links, escaped twice for HTML because the frame document sits escaped in the
 * `srcdoc` attribute (`embedMarkup`; in Go, `html.EscapeString(html.EscapeString(url))`). Left in
 * place, the frame loads no stylesheet and no frame control, and decode() leaves the frame's
 * measurements out.
 */
export const STYLESHEET_URL_TOKEN = '{{stylesheet}}';

/** Element id, font family and container name prefixes used in the generated markup. */
const EL = 'ncp';
const FONT = 'ncf';
const BOX = 'ncm';

/**
 * Selector suffix that lifts a rule to id specificity without matching anything else: no element
 * has the id `ncp` (bit elements are `ncp<n>`).
 */
const LIFT = ':not(#ncp)';

/**
 * Rules for the markup itself. Every declaration is `!important`: the probes are embedded in host
 * pages, and host rules must not move what they measure.
 *
 * - `.ncp`, the root, is a 1px box that clips its content: rendered (background images of
 *   `display: none` elements never load) but invisible, and its content never reaches the host's
 *   scrollable overflow. It also resets the inherited properties that change text widths and that
 *   the `font` shorthand of a measurement does not reset. The language, which CSS cannot reset,
 *   is pinned in the markup (`lang="en"`, see `result`).
 * - `.ncpi` is the body inside it, wide enough that measured containers are never squeezed.
 * - Every box gets the box properties that host resets commonly set on all elements.
 * - Measured controls and their pseudo-elements get the user agent's styles (`all: revert`), so
 *   that their widths are the client's defaults, not the host's button theme.
 */
const ROOT_CSS = [
  rule(
    '.ncp',
    'position:absolute;top:0;left:0;width:1px;height:1px;overflow:hidden;opacity:0;' +
      'pointer-events:none;writing-mode:horizontal-tb;direction:ltr;text-rendering:auto;' +
      '-webkit-text-size-adjust:100%;text-size-adjust:100%',
  ),
  rule('.ncpi', 'width:4000px;height:auto'),
  rule(
    `.ncp${LIFT},.ncp div${LIFT},.ncp i${LIFT}`,
    'margin:0;padding:0;border:0;box-sizing:content-box;min-width:0;max-width:none;' +
      'min-height:0;max-height:none;float:none;scrollbar-width:auto;scrollbar-color:auto;' +
      'scrollbar-gutter:auto',
  ),
  rule('.ncp i', 'display:block;width:1px;height:1px;line-height:1'),
  rule(
    `.ncp button${LIFT},.ncp input${LIFT},.ncp button${LIFT}::before,.ncp button${LIFT}::after`,
    'all:revert',
  ),
  // A separate rule: a selector list with a pseudo-element the client does not know is dropped.
  rule(`.ncp input${LIFT}::file-selector-button`, 'all:revert'),
  // The probe frame keeps its size whatever the host's rules for iframes; the root clips it.
  rule(
    `.ncp iframe${LIFT}`,
    'all:revert;display:block;width:120px;height:20px;margin:0;padding:0;border:0',
  ),
].join('');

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
  /** Markup of the probe frame's document (see `MeasureGroup.frame`). */
  private readonly frame: string[] = [];
  private readonly bits: BitInfo[] = [];
  private boxes = 0;

  constructor(private readonly base: string) {}

  result(): GeneratedProbes {
    // lang="en": generic families such as `serif` resolve to the client's default fonts for Latin
    // text, not to the fonts of the host page's language, so ch and lh readings describe the client
    // and do not change when the host sets or switches `<html lang>`. A tag without a language does
    // not hold in Firefox (review round 3, css-probes-r3-1): it resolves lang="" through the fonts
    // of the OS locale and settles them late, so the first page after the browser starts loads two
    // intervals for a measurement (issue #50). Of the tags tried, "en" did so least often (README).
    const root = (markup: string[]) =>
      `<div class="${EL}" lang="en" aria-hidden="true"><div class="${EL}i">${markup.join('')}</div></div>`;
    const html = [...this.html];
    if (this.frame.length > 0) {
      if (!this.bits.some((b) => b.id === CONTROL_FRAME)) {
        throw new Error(`measurements in the probe frame need the control ${CONTROL_FRAME}`);
      }
      // The frame is a document of its own, so host rules that reach every element of the page
      // (a global ::-webkit-scrollbar) do not reach it (review round 3, css-probes-3). It has the
      // host's origin, so it sits in the host's process, and it inherits the host's
      // Content-Security-Policy, which treats its stylesheet like the page's own. A srcdoc
      // document is never in quirks mode; the doctype keeps that obvious.
      const doc = `<!doctype html><link rel="stylesheet" href="${STYLESHEET_URL_TOKEN}">${root(this.frame)}`;
      html.push(
        `<iframe tabindex="-1" aria-hidden="true" srcdoc="${escapeAttribute(doc)}"></iframe>`,
      );
    }
    return { stylesheet: this.css.join(''), html: root(html), bits: this.bits };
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
      if ((c.frame === true) !== (c.id === CONTROL_FRAME)) {
        throw new Error(`${c.id}: the probe frame's control is ${CONTROL_FRAME}, and only it`);
      }
      const html = c.frame ? this.frame : this.html;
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
        html.push(`<i id="${EL}${bit}"></i>`);
      } else {
        this.css.push(
          `@font-face{font-family:${FONT}${bit};src:${this.url(bit)}}#${EL}${bit}{font-family:${FONT}${bit}}`,
        );
        html.push(`<i id="${EL}${bit}">a</i>`);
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
    // decode() reads a probe measurement as one-hot (exactly one interval loads) and reports a
    // group with two loaded intervals as unstable, so probe measurements must be intervals.
    if ((group.role ?? 'probe') === 'probe' && (group.conditions || !group.bounds?.length)) {
      throw new Error(`${group.group}: a probe measurement needs bounds, not conditions`);
    }
    const box = `${BOX}${this.boxes++}`;
    const conditions = group.conditions ?? intervals(group.bounds ?? []);
    this.css.push(rule(`.${box}`, `container:${box}/inline-size;${group.style}`));
    const elements: string[] = [];
    for (const [suffix, condition] of conditions) {
      const bit = this.add({
        id: `${group.group}.${suffix}`,
        role: group.role ?? 'probe',
        kind: 'container',
        group: group.group,
        condition,
        onLoad: true,
        control: group.frame ? CONTROL_FRAME : CONTROL_BACKGROUND,
      });
      this.css.push(
        `@container ${box} ${condition}{#${EL}${bit}{background-image:${this.url(bit)}}}`,
      );
      elements.push(`<i id="${EL}${bit}"></i>`);
    }
    const container = `<div class="${box}">${elements.join('')}</div>`;
    const html = group.frame ? this.frame : this.html;
    if (group.wrap === undefined && group.wrapStyle === undefined && group.repeat === undefined) {
      html.push(container);
      return;
    }
    let repeated = '';
    if (group.repeat) {
      const { count, style } = group.repeat;
      if (!Number.isInteger(count) || count < 1 || count > 1000) {
        throw new Error(`${group.group}: repeat count ${count} is not between 1 and 1000`);
      }
      this.css.push(rule(`.ncp .${box}r${LIFT}`, 'display:flex;width:max-content;height:1px'));
      this.css.push(rule(`.ncp .${box}r${LIFT}>i${LIFT}`, `flex:none;height:1px;${style}`));
      repeated = `<div class="${box}r">${'<i></i>'.repeat(count)}</div>`;
    }
    this.css.push(rule(`.${box}w`, group.wrapStyle ?? 'display:inline-block'));
    html.push(`<div class="${box}w">${repeated}${group.wrap ?? ''}${container}</div>`);
  }
}

/**
 * The catalog markup ready to embed: `STYLESHEET_URL_TOKEN` replaced by the URL of the stylesheet
 * the page links (absolute or relative to the page, as in that link), escaped for the frame.
 */
export function embedMarkup(html: string, stylesheetUrl: string): string {
  const url = escapeAttribute(escapeAttribute(stylesheetUrl));
  // A function, not a string: replaceAll reads $$, $&, $` and $' in a replacement string.
  return html.replaceAll(STYLESHEET_URL_TOKEN, () => url);
}

/** Escapes text for a double-quoted HTML attribute value (and for element content). */
export function escapeAttribute(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

/** A style rule whose declarations are all `!important`. */
function rule(selector: string, declarations: string): string {
  return `${selector}{${important(declarations)}}`;
}

/** Marks every declaration of a declaration list `!important`. */
export function important(declarations: string): string {
  if (/[{}]/.test(declarations)) throw new Error(`not a declaration list: ${declarations}`);
  return declarations
    .split(';')
    .map((d) => d.trim())
    .filter((d) => d !== '')
    .map((d) => (/!\s*important$/i.test(d) ? d : `${d}!important`))
    .join(';');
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
