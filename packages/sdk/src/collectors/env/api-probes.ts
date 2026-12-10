// The 95 API probes of env.api-surface (W9 contract §2): FingerprintJS's engine and vendor checks
// (isChromium, isWebKit, isGecko143OrNewer…), ThumbmarkJS's navigator.brave and FingerprintJS's
// touch checks, in the order of W9's reference collector. They double as an API-presence vector
// for version estimation (plan §5.7 rule 3). A probe that throws records `null`.

type Scope = Record<string, unknown>;
type Probe = (w: Scope) => unknown;

const WINDOW_KEYS = [
  'MSCSSMatrix',
  'msSetImmediate',
  'msIndexedDB',
  'msWriteProfilerMark',
  'MSStream',
  'webkitResolveLocalFileSystemURL',
  'BatteryManager',
  'webkitMediaStream',
  'webkitSpeechGrammar',
  'ApplePayError',
  'CSSPrimitiveValue',
  'Counter',
  'RGBColor',
  'WebKitMediaKeys',
  'safari',
  'ongestureend',
  'TouchEvent',
  'orientation',
  'onmozfullscreenchange',
  'mozInnerScreenX',
  'CSSMozDocumentRule',
  'CanvasCaptureMediaStream',
  'MediaSettingsRange',
  'RTCEncodedAudioFrame',
  'Iterator',
  'DOMRectList',
  'RTCPeerConnectionIceEvent',
  'SVGGeometryElement',
  'ontransitioncancel',
  'CSSCounterStyleRule',
  'MediaSource',
  'HTMLInputElement',
  'NetworkInformation',
  'onorientationchange',
  'ontouchstart',
];
const NAVIGATOR_KEYS = [
  'msMaxTouchPoints',
  'msPointerEnabled',
  'msLaunchUri',
  'msSaveBlob',
  'webkitPersistentStorage',
  'webkitTemporaryStorage',
  'buildID',
  'userActivation',
  'globalPrivacyControl',
  'getStorageUpdates',
  'devicePosture',
];
const DOCUMENT_KEYS = ['caretPositionFromPoint'];
const PROTOTYPE_KEYS: ReadonlyArray<readonly [string, string]> = [
  ['HTMLElement', 'autocapitalize'],
  ['Document', 'pointerLockElement'],
  ['Set', 'union'],
  ['URLPattern', 'hasRegExpGroups'],
  ['WebGLRenderingContext', 'RGB8'],
  ['AudioContext', 'onerror'],
  ['HTMLButtonElement', 'popover'],
  ['CompositionEvent', 'locale'],
  ['HTMLInputElement', 'capture'],
  ['NetworkInformation', 'ontypechange'],
  ['Audio', 'srLatency'],
  ['Audio', 'srChannelCount'],
  ['Image', 'getTextInformation'],
];
const STATIC_KEYS: ReadonlyArray<readonly [string, string]> = [['Promise', 'try']];
const CSS_CONDITIONS: ReadonlyArray<readonly string[]> = [
  ['color', 'light-dark(#000, #fff)'],
  ['height', '1lh'],
  ['selector(::details-content)'],
  ['selector(::before::marker)'],
  ['selector(::after::marker)'],
  ['ruby-align', 'space-around'],
  ['font-size-adjust: ex-height 0.5'],
  ['text-transform: full-width'],
];
const OBJECT_KEYS = [
  'chrome',
  'safari',
  '__crWeb',
  '__gCrWeb',
  'yandex',
  '__yb',
  '__ybro',
  '__firefox__',
  '__edgeTrackingPreventionStatistics',
  'webkit',
  'oprt',
  'samsungAr',
  'ucweb',
  'UCShellJava',
  'puffinDevice',
];

const object = (value: unknown): Scope => value as Scope;
const NATIVE_PRINT = /^function\s.*?\{\s*\[native code]\s*}$/;

/** Probe id → probe, in the reference collector's order. */
export const API_PROBES: ReadonlyArray<readonly [string, Probe]> = [
  ...WINDOW_KEYS.map((key): [string, Probe] => [`in:window.${key}`, (w) => key in w]),
  ...NAVIGATOR_KEYS.map((key): [string, Probe] => [
    `in:navigator.${key}`,
    (w) => key in object(w.navigator),
  ]),
  ...DOCUMENT_KEYS.map((key): [string, Probe] => [
    `in:document.${key}`,
    (w) => key in object(w.document),
  ]),
  ...PROTOTYPE_KEYS.map(([iface, key]): [string, Probe] => [
    `in:${iface}.prototype.${key}`,
    (w) => (w[iface] ? key in object(object(w[iface]).prototype) : null),
  ]),
  ...STATIC_KEYS.map(([iface, key]): [string, Probe] => [
    `in:${iface}.${key}`,
    (w) => (w[iface] ? key in object(w[iface]) : null),
  ]),
  [
    'in:visualViewport.segments',
    (w) => (w.visualViewport ? 'segments' in object(w.visualViewport) : null),
  ],
  [
    'in:document.documentElement.style.MozAppearance',
    (w) => {
      const root = object(object(w.document).documentElement);
      const style = root ? root.style : undefined;
      return style ? 'MozAppearance' in object(style) : null;
    },
  ],
  ['in:newAudio.sinkId', (w) => 'sinkId' in new (w.Audio as new () => object)()],
  ...CSS_CONDITIONS.map((args): [string, Probe] => [
    `css:${args.join('|')}`,
    (w) => (object(w.CSS).supports as (...a: string[]) => boolean).call(w.CSS, ...args),
  ]),
  ['str:window.Intl', (w) => `${w.Intl}`],
  ['str:window.Reflect', (w) => `${w.Reflect}`],
  ['str:window.browser', (w) => String(w.browser)],
  ['native:window.print', (w) => NATIVE_PRINT.test(String(w.print))],
  [
    'truthy:Element.prototype.webkitRequestFullscreen',
    (w) => !!object(object(w.Element).prototype).webkitRequestFullscreen,
  ],
  ['truthy:navigator.brave', (w) => !!object(w.navigator).brave],
  ...OBJECT_KEYS.map((key): [string, Probe] => [
    `obj:window.${key}`,
    (w) => !!(w[key] && typeof w[key] === 'object'),
  ]),
];

/** Probes whose own failure means `false` rather than `null` (reference collector semantics). */
const FALSE_ON_ERROR: ReadonlyArray<readonly [string, Probe]> = [
  [
    'call:document.createEvent(TouchEvent)',
    (w) => {
      (object(w.document).createEvent as (type: string) => unknown).call(w.document, 'TouchEvent');
      return true;
    },
  ],
  [
    'intl:collation:dict',
    (w) => {
      const intl = object(w.Intl);
      const supportedValuesOf = intl?.supportedValuesOf as ((key: string) => string[]) | undefined;
      return !!(intl && supportedValuesOf?.call(intl, 'collation').includes('dict'));
    },
  ],
];

/** Every probe id, in order: `params.probes` of the registry entry. */
export const API_PROBE_IDS: readonly string[] = [
  ...API_PROBES.map(([id]) => id),
  ...FALSE_ON_ERROR.map(([id]) => id),
];

/** Runs every probe against a global scope. */
export function runApiProbes(scope: object): Record<string, unknown> {
  const w = scope as Scope;
  const out: Record<string, unknown> = {};
  for (const [id, probe] of API_PROBES) {
    try {
      out[id] = probe(w);
    } catch {
      out[id] = null;
    }
  }
  for (const [id, probe] of FALSE_ON_ERROR) {
    try {
      out[id] = probe(w);
    } catch {
      out[id] = false;
    }
  }
  return out;
}
