import { CONTROL_BACKGROUND, CONTROL_FONT, CONTROL_FRAME } from './generate.js';
import type { ProbeCatalog } from './types.js';

/**
 * Catalog version 1 (registry css.nojs-probes, plan §4.3 C6). Mechanisms follow Cascading Spy
 * Sheets (Trampert et al., NDSS 2025; github.com/cispa/cascading-spy-sheets, MIT): conditional
 * `url()` loads under `@media`, `@supports` and `@container`, `image-set()` selection and
 * `@font-face` fallback chains. Interval bounds are first guesses from common font metrics and
 * screen sizes; tune them in a later version with lab data (repro/envs).
 *
 * Never reorder or edit a published version: bit numbers and ids are part of recorded evidence.
 * Add a new catalog version instead.
 */
export const CATALOG_V1: ProbeCatalog = {
  name: 'nunchi-css',
  version: 1,
  groups: [
    {
      kind: 'control',
      controls: [
        { id: CONTROL_BACKGROUND, mechanism: 'background' },
        { id: CONTROL_FONT, mechanism: 'font' },
      ],
    },
    // Canaries never hold: a load means the client fetched URLs regardless of conditions.
    {
      kind: 'media',
      group: 'canary.media',
      role: 'canary',
      conditions: [['never', '(min-width: 1000000px)']],
    },
    {
      kind: 'supports',
      group: 'canary.supports',
      role: 'canary',
      conditions: [['never', '(nunchi-canary: 1)']],
    },
    {
      kind: 'container',
      group: 'canary.container',
      role: 'canary',
      style: 'width:10px',
      conditions: [['never', '(width >= 1000000px)']],
    },

    // Media features (C1, also available without JavaScript).
    {
      kind: 'media',
      group: 'media.prefers-color-scheme',
      conditions: [
        ['light', '(prefers-color-scheme: light)'],
        ['dark', '(prefers-color-scheme: dark)'],
      ],
    },
    {
      kind: 'media',
      group: 'media.prefers-reduced-motion',
      conditions: [['reduce', '(prefers-reduced-motion: reduce)']],
    },
    {
      kind: 'media',
      group: 'media.prefers-contrast',
      conditions: [
        ['more', '(prefers-contrast: more)'],
        ['less', '(prefers-contrast: less)'],
        ['custom', '(prefers-contrast: custom)'],
      ],
    },
    {
      kind: 'media',
      group: 'media.forced-colors',
      conditions: [['active', '(forced-colors: active)']],
    },
    {
      kind: 'media',
      group: 'media.inverted-colors',
      conditions: [['inverted', '(inverted-colors: inverted)']],
    },
    {
      kind: 'media',
      group: 'media.prefers-reduced-transparency',
      conditions: [['reduce', '(prefers-reduced-transparency: reduce)']],
    },
    {
      kind: 'media',
      group: 'media.prefers-reduced-data',
      conditions: [['reduce', '(prefers-reduced-data: reduce)']],
    },
    {
      kind: 'media',
      group: 'media.color-gamut',
      conditions: [
        ['srgb', '(color-gamut: srgb)'],
        ['p3', '(color-gamut: p3)'],
        ['rec2020', '(color-gamut: rec2020)'],
      ],
    },
    {
      kind: 'media',
      group: 'media.dynamic-range',
      conditions: [
        ['high', '(dynamic-range: high)'],
        ['video-high', '(video-dynamic-range: high)'],
      ],
    },
    {
      kind: 'media',
      group: 'media.pointer',
      conditions: [
        ['none', '(pointer: none)'],
        ['coarse', '(pointer: coarse)'],
        ['fine', '(pointer: fine)'],
        ['any-coarse', '(any-pointer: coarse)'],
        ['any-fine', '(any-pointer: fine)'],
      ],
    },
    {
      kind: 'media',
      group: 'media.hover',
      conditions: [
        ['hover', '(hover: hover)'],
        ['none', '(hover: none)'],
        ['any-hover', '(any-hover: hover)'],
      ],
    },
    {
      kind: 'media',
      group: 'media.update',
      conditions: [
        ['none', '(update: none)'],
        ['slow', '(update: slow)'],
        ['fast', '(update: fast)'],
      ],
    },
    {
      kind: 'media',
      group: 'media.scripting',
      conditions: [
        ['none', '(scripting: none)'],
        ['initial-only', '(scripting: initial-only)'],
        ['enabled', '(scripting: enabled)'],
      ],
    },
    {
      kind: 'media',
      group: 'media.display-mode',
      conditions: [
        ['browser', '(display-mode: browser)'],
        ['minimal-ui', '(display-mode: minimal-ui)'],
        ['standalone', '(display-mode: standalone)'],
        ['fullscreen', '(display-mode: fullscreen)'],
        ['picture-in-picture', '(display-mode: picture-in-picture)'],
      ],
    },
    {
      kind: 'media',
      group: 'media.output',
      conditions: [
        ['monochrome', '(monochrome)'],
        ['grid', '(grid)'],
        ['overflow-block-scroll', '(overflow-block: scroll)'],
        ['overflow-block-paged', '(overflow-block: paged)'],
        ['overflow-block-none', '(overflow-block: none)'],
        ['color-8', '(min-color: 8)'],
        ['color-10', '(min-color: 10)'],
      ],
    },
    {
      kind: 'media',
      group: 'media.resolution',
      conditions: [
        ['lt-1', '(resolution < 1dppx)'],
        ['1-1.25', '(1dppx <= resolution < 1.25dppx)'],
        ['1.25-1.5', '(1.25dppx <= resolution < 1.5dppx)'],
        ['1.5-2', '(1.5dppx <= resolution < 2dppx)'],
        ['2-2.5', '(2dppx <= resolution < 2.5dppx)'],
        ['2.5-3', '(2.5dppx <= resolution < 3dppx)'],
        ['ge-3', '(resolution >= 3dppx)'],
      ],
    },
    {
      kind: 'media',
      group: 'media.device-width',
      conditions: [
        ['lt-768', '(device-width < 768px)'],
        ['768-1024', '(768px <= device-width < 1024px)'],
        ['1024-1280', '(1024px <= device-width < 1280px)'],
        ['1280-1366', '(1280px <= device-width < 1366px)'],
        ['1366-1440', '(1366px <= device-width < 1440px)'],
        ['1440-1536', '(1440px <= device-width < 1536px)'],
        ['1536-1600', '(1536px <= device-width < 1600px)'],
        ['1600-1920', '(1600px <= device-width < 1920px)'],
        ['1920-2560', '(1920px <= device-width < 2560px)'],
        ['2560-3840', '(2560px <= device-width < 3840px)'],
        ['ge-3840', '(device-width >= 3840px)'],
      ],
    },

    // Feature support (C5): the set identifies engine and version.
    {
      kind: 'supports',
      group: 'supports',
      conditions: [
        ['has', 'selector(:has(a))'],
        ['container-queries', '(container-type: inline-size)'],
        ['anchor-positioning', '(anchor-name: --a)'],
        ['position-try', '(position-try-fallbacks: flip-block)'],
        ['text-wrap-balance', '(text-wrap: balance)'],
        ['text-wrap-pretty', '(text-wrap: pretty)'],
        ['color-mix', '(color: color-mix(in srgb, red, blue))'],
        ['relative-color', '(color: rgb(from red r g b))'],
        ['trig-functions', '(width: calc(sin(1rad) * 1px))'],
        ['stepped-functions', '(width: round(1.5px, 1px))'],
        ['view-transitions', '(view-transition-name: a)'],
        ['field-sizing', '(field-sizing: content)'],
        ['interpolate-size', '(interpolate-size: allow-keywords)'],
        ['scrollbar-gutter', '(scrollbar-gutter: stable)'],
        ['text-box-trim', '(text-box-trim: trim-both)'],
        ['details-content', 'selector(::details-content)'],
        ['reading-flow', '(reading-flow: normal)'],
        ['base-select', '(appearance: base-select)'],
        ['font-size-adjust-from-font', '(font-size-adjust: from-font)'],
        ['math-depth', '(math-depth: 1)'],
        ['display-ruby', '(display: ruby)'],
        ['hanging-punctuation', '(hanging-punctuation: first)'],
        ['initial-letter', '(initial-letter: 2)'],
        ['webkit-touch-callout', '(-webkit-touch-callout: none)'],
        ['moz-appearance', '(-moz-appearance: none)'],
        ['webkit-box-reflect', '(-webkit-box-reflect: above)'],
        ['zoom', '(zoom: 1)'],
        ['transition-behavior', '(transition-behavior: allow-discrete)'],
        ['scroll-timeline', '(animation-timeline: scroll())'],
        ['text-spacing-trim', '(text-spacing-trim: normal)'],
        ['text-autospace', '(text-autospace: normal)'],
        ['dynamic-range-limit', '(dynamic-range-limit: standard)'],
        ['corner-shape', '(corner-shape: squircle)'],
        ['overlay', '(overlay: auto)'],
        ['scroll-marker-group', '(scroll-marker-group: after)'],
        ['open-pseudo', 'selector(:open)'],
        ['user-valid', 'selector(:user-valid)'],
        ['font-variant-emoji', '(font-variant-emoji: emoji)'],
        ['font-tech-colrv1', 'font-tech(color-COLRv1)'],
        ['font-format-woff2', 'font-format(woff2)'],
      ],
    },

    // Installed fonts: the fallback URL loads when local() finds nothing. local() matches a face's
    // full name (name ID 4) or PostScript name (name ID 6), not its family, so every probe lists
    // the regular face's names; several names cover the family's builds on different platforms.
    // test/fonts.test.ts checks the names against the name tables of the fonts installed wherever
    // the tests run, and test/browser/fonts.spec.ts checks every probe in the browsers there: on
    // Windows in Chromium, Chrome, Edge and Firefox, on macOS 15 in WebKit, Chrome and Firefox, on
    // Linux in Chromium and Firefox (CI runs all three).
    {
      kind: 'font-local',
      group: 'font.local',
      fonts: [
        { suffix: 'arial', family: 'Arial', local: ['Arial', 'ArialMT'] },
        { suffix: 'segoe-ui', family: 'Segoe UI', local: ['Segoe UI', 'SegoeUI'] },
        // A variable font, which browsers match by different names (review round 3,
        // css-probes-1): Chromium matches DirectWrite's name of the default instance, "Segoe UI
        // Variable Text"; Firefox matches that name only until a page uses the family "Segoe UI
        // Variable", and from then on the name-table names "Segoe UI Variable" and
        // "SegoeUIVariable".
        {
          suffix: 'segoe-ui-variable',
          family: 'Segoe UI Variable',
          local: ['Segoe UI Variable Text', 'Segoe UI Variable', 'SegoeUIVariable'],
        },
        { suffix: 'calibri', family: 'Calibri', local: ['Calibri'] },
        { suffix: 'cambria', family: 'Cambria', local: ['Cambria'] },
        { suffix: 'consolas', family: 'Consolas', local: ['Consolas'] },
        {
          suffix: 'malgun-gothic',
          family: 'Malgun Gothic',
          local: ['Malgun Gothic', 'MalgunGothic'],
        },
        {
          suffix: 'yu-gothic',
          family: 'Yu Gothic',
          local: ['Yu Gothic Regular', 'YuGothic-Regular'],
        },
        { suffix: 'ms-gothic', family: 'MS Gothic', local: ['MS Gothic', 'MS-Gothic'] },
        {
          suffix: 'leelawadee-ui',
          family: 'Leelawadee UI',
          local: ['Leelawadee UI', 'LeelawadeeUI'],
        },
        // macOS: names from Apple's name tables, checked on macOS 15 (CI).
        { suffix: 'gill-sans', family: 'Gill Sans', local: ['Gill Sans', 'GillSans'] },
        {
          suffix: 'helvetica-neue',
          family: 'Helvetica Neue',
          local: ['Helvetica Neue', 'HelveticaNeue'],
        },
        { suffix: 'menlo', family: 'Menlo', local: ['Menlo Regular', 'Menlo-Regular'] },
        {
          suffix: 'apple-sd-gothic-neo',
          family: 'Apple SD Gothic Neo',
          local: ['Apple SD Gothic Neo Regular', 'AppleSDGothicNeo-Regular'],
        },
        {
          suffix: 'hiragino-sans',
          family: 'Hiragino Sans',
          local: ['Hiragino Sans W3', 'HiraginoSans-W3'],
        },
        // macOS 15 ships it only as a variable font, whose own names are "PingFang SC" and
        // "PingFangSC-Medium" (CI, review round 3). WebKit, Chrome and Firefox there match the
        // instance names as well, also after a page used the family.
        {
          suffix: 'pingfang-sc',
          family: 'PingFang SC',
          local: ['PingFang SC Regular', 'PingFangSC-Regular', 'PingFang SC'],
        },
        // Linux: builds differ in whether the regular face's full name carries "Regular".
        {
          suffix: 'ubuntu',
          family: 'Ubuntu',
          local: ['Ubuntu', 'Ubuntu Regular', 'Ubuntu-Regular'],
        },
        { suffix: 'dejavu-sans', family: 'DejaVu Sans', local: ['DejaVu Sans', 'DejaVuSans'] },
        {
          suffix: 'liberation-sans',
          family: 'Liberation Sans',
          local: ['Liberation Sans', 'LiberationSans'],
        },
        {
          suffix: 'cantarell',
          family: 'Cantarell',
          local: ['Cantarell', 'Cantarell Regular', 'Cantarell-Regular'],
        },
        {
          suffix: 'noto-sans',
          family: 'Noto Sans',
          local: ['Noto Sans', 'Noto Sans Regular', 'NotoSans-Regular'],
        },
        {
          suffix: 'roboto',
          family: 'Roboto',
          local: ['Roboto', 'Roboto Regular', 'Roboto-Regular'],
        },
      ],
    },

    // image-set(): resolution choice and image type support.
    {
      kind: 'image-set',
      group: 'image-set.resolution',
      mode: 'choice',
      candidates: [
        ['1x', '1x'],
        ['1.5x', '1.5x'],
        ['2x', '2x'],
        ['3x', '3x'],
      ],
    },
    {
      kind: 'image-set',
      group: 'image-set.type',
      mode: 'each',
      candidates: [
        ['avif', 'type("image/avif")'],
        ['webp', 'type("image/webp")'],
        ['jxl', 'type("image/jxl")'],
      ],
    },

    // Container-query measurements: exactly one interval loads per measurement.
    {
      kind: 'container',
      group: 'measure.serif-ch',
      style: 'width:100ch;font:16px serif',
      bounds: [760, 790, 810, 860, 920, 980, 1040],
    },
    {
      kind: 'container',
      group: 'measure.sans-serif-ch',
      style: 'width:100ch;font:16px sans-serif',
      bounds: [850, 880, 888, 892, 896, 905, 930, 1000],
    },
    {
      kind: 'container',
      group: 'measure.monospace-ch',
      style: 'width:100ch;font:16px monospace',
      bounds: [850, 900, 955, 961, 970],
    },
    {
      kind: 'container',
      group: 'measure.system-ui-ch',
      style: 'width:100ch;font:16px system-ui',
      bounds: [850, 880, 890, 895, 900, 910, 930, 1000],
    },
    // Without lh support the declaration width:100lh is dropped and the 1px fallback stays: the
    // first interval, lt-100, which no font reaches (a normal line height below 1px). Tall CJK
    // default fonts (23px and more) land in the upper intervals.
    {
      kind: 'container',
      group: 'measure.serif-lh',
      style: 'width:1px;width:100lh;font:16px serif',
      bounds: [100, 1700, 1800, 1850, 1900, 1950, 2000, 2200],
    },
    {
      kind: 'container',
      group: 'measure.button',
      wrap: '<button type="button" tabindex="-1">Probe</button>',
      style: 'width:100%',
      bounds: [40, 44, 47, 50, 53, 56, 60, 66],
    },
    {
      kind: 'container',
      group: 'measure.file-input',
      wrap: '<input type="file" tabindex="-1">',
      style: 'width:100%',
      bounds: [180, 200, 220, 240, 260, 280, 300, 330],
    },
    // In the probe frame (review round 3, css-probes-3): a host's global ::-webkit-scrollbar
    // rule moved this reading in Chromium and WebKit, and does not reach another document.
    {
      kind: 'container',
      group: 'measure.scrollbar',
      wrapStyle: 'width:100px;height:8px;overflow-y:scroll',
      style: 'height:1px',
      bounds: [80, 83, 84, 86, 88, 92, 99, 100],
      frame: true,
    },
    {
      kind: 'container',
      group: 'measure.safe-area-top',
      style: 'width:env(safe-area-inset-top, 0px)',
      bounds: [1, 30, 45, 55],
    },
    // Last, so that the bits before it keep their numbers: the probe frame applied the stylesheet.
    { kind: 'control', controls: [{ id: CONTROL_FRAME, mechanism: 'background', frame: true }] },
  ],
};
