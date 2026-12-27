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
  /**
   * `background` loads a background image, `font` a web font used by rendered text. The control
   * with `frame` sits in the probe frame (see `MeasureGroup.frame`) and must be `control.frame`.
   */
  controls: { id: string; mechanism: 'background' | 'font'; frame?: boolean }[];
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
 * `@font-face { src: local(<name>), ..., url(<bit>) }`: the URL loads when no listed face is
 * installed, so the condition "font is installed" is false when the bit is set.
 */
export interface FontLocalGroup {
  kind: 'font-local';
  group: string;
  fonts: FontProbe[];
}

/** One installed-font probe. */
export interface FontProbe {
  /** Condition id suffix. */
  suffix: string;
  /** The family the probe detects (name ID 1 or 16). Documents the probe; not emitted. */
  family: string;
  /**
   * Names `local()` matches: the full name (name ID 4) or PostScript name (name ID 6) of a face of
   * the family, never a family name that no face carries. List several to cover the family's
   * builds on different platforms.
   */
  local: string[];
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
  /**
   * Declarations that size the container, e.g. `width: 100ch; font: 16px serif`. They are emitted
   * `!important`, so host page rules cannot resize the container.
   */
  style: string;
  /**
   * Markup placed before the container inside a shrink-wrapping box; the container is as wide as
   * it. `<button>` and `<input>` elements in it are reset to the user agent's styles.
   */
  wrap?: string;
  /** Declarations for the shrink-wrapping box (default `display: inline-block`), also `!important`. */
  wrapStyle?: string;
  /**
   * Boxes laid out side by side before the container inside the shrink-wrapping box, `count` of
   * them, each sized by `style` (also `!important`): the container is as wide as their sum. Each
   * box's size is rounded to the engine's layout unit, so a sum of many fractional sizes tells
   * the unit apart (catalog version 2, `measure.layout-unit`).
   */
  repeat?: { count: number; style: string };
  /**
   * Measure in the probe frame, an `<iframe srcdoc>` with a document of its own, for sizes that
   * host rules reaching every element of the page would change (a global `::-webkit-scrollbar`).
   * Its bits depend on the frame's control, `control.frame`, which the catalog must define.
   */
  frame?: boolean;
  /** Interval bounds in px, ascending; bits cover (-inf, b0), [b0, b1), ..., [bn, +inf). */
  bounds?: number[];
  /**
   * Explicit container conditions instead of intervals, for canaries only (a condition that never
   * holds): a probe measurement must be one-hot, so the generator requires `bounds` for it.
   */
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
  /**
   * The condition exactly as written in the stylesheet; for `font-local`, the `local()` sources,
   * e.g. `local("Yu Gothic Regular"),local("YuGothic-Regular")`.
   */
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
