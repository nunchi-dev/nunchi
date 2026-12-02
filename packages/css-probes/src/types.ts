/** Role of a bit: probes carry information, controls and canaries check the client. */
export type Role = 'probe' | 'control' | 'canary';

/** Mechanism that turns a condition into a conditional resource load. */
export type Kind = 'control' | 'media' | 'supports' | 'container' | 'font-local' | 'image-set';

/**
 * One group of probes. A group emits its own markup and rules and allocates one bit per
 * condition, in order.
 */
export type ProbeGroup =
  | ControlGroup
  | MediaGroup
  | SupportsGroup
  | FontLocalGroup
  | ImageSetGroup
  | MeasureGroup;

/** Unconditional loads: prove that the client applied the stylesheet and loads resources. */
export interface ControlGroup {
  kind: 'control';
  /** `background` loads a background image, `font` a web font used by rendered text. */
  controls: { id: string; mechanism: 'background' | 'font' }[];
}

/** `@media` conditions, one bit each. */
export interface MediaGroup {
  kind: 'media';
  group: string;
  role?: 'probe' | 'canary';
  /** Condition id suffix and media condition, e.g. `['dark', '(prefers-color-scheme: dark)']`. */
  conditions: [string, string][];
}

/** `@supports` conditions, one bit each. */
export interface SupportsGroup {
  kind: 'supports';
  group: string;
  role?: 'probe' | 'canary';
  conditions: [string, string][];
}

/**
 * `@font-face { src: local(<font>), url(<bit>) }`: the URL loads when the local font is missing,
 * so the condition "font is installed" is false when the bit is set.
 */
export interface FontLocalGroup {
  kind: 'font-local';
  group: string;
  /** Condition id suffix and the font's full or PostScript name. */
  fonts: [string, string][];
}

/** `image-set()`: the client picks one candidate (resolution) or skips unsupported types. */
export interface ImageSetGroup {
  kind: 'image-set';
  group: string;
  /**
   * `choice`: one image-set with every candidate, exactly one loads.
   * `each`: one image-set per candidate, each loads when the client supports it.
   */
  mode: 'choice' | 'each';
  /** Condition id suffix and the candidate's descriptor, e.g. `['2x', '2x']`, `['avif', 'type("image/avif")']`. */
  candidates: [string, string][];
}

/**
 * A size measured with a container query: the container's inline size is set by `style` (and,
 * for element widths, by `wrap` markup that shrink-wraps it). One bit per interval; exactly one
 * loads when the client supports container queries.
 */
export interface MeasureGroup {
  kind: 'container';
  group: string;
  role?: 'probe' | 'canary';
  /** Declarations that size the container, e.g. `width: 100ch; font: 16px serif`. */
  style: string;
  /** Markup placed before the container inside a shrink-wrapping box; the container is as wide as it. */
  wrap?: string;
  /** Declarations for the shrink-wrapping box (default `display: inline-block`). */
  wrapStyle?: string;
  /** Interval bounds in px, ascending; bits cover (-inf, b0), [b0, b1), ..., [bn, +inf). */
  bounds?: number[];
  /** Explicit container conditions instead of intervals, e.g. a canary that never holds. */
  conditions?: [string, string][];
}

/** A versioned list of probe groups. */
export interface ProbeCatalog {
  name: string;
  version: number;
  groups: ProbeGroup[];
}

/** One bit of a generated catalog, as the server and decoders see it. */
export interface BitInfo {
  bit: number;
  id: string;
  role: Role;
  kind: Kind;
  group: string;
  /** The condition exactly as written in the stylesheet (font name for `font-local`). */
  condition: string;
  /** Value of the condition when the URL loads (false for `font-local`). */
  onLoad: boolean;
  /** Id of the control bit that must load for this bit to be interpretable. */
  control: string;
}

/** The catalog document the server loads (`catalog/*.json`). */
export interface CatalogDocument {
  format: 1;
  catalog: string;
  version: number;
  generator: string;
  bits: BitInfo[];
  stylesheet: string;
  html: string;
}
