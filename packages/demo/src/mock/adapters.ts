import type { SignalId } from '@nunchi/sdk';
import type {
  AdapterGap,
  AdapterResult,
  AdapterTarget,
  JsonValue,
  NetworkLayer,
} from '../data/model.js';
import type { Persona } from './personas.js';
import { createRng, type Rng, seedFrom } from './rng.js';

// Sample `adapters[]` in the shape of track W9's report section (docs/proposals/W9-contract.md §6,
// analysis/src/nunchi_analysis/adapters/report.py): client libraries, then the capture server's
// network fingerprints, then the research models. Ids, targets, measurement names and notes are
// W9's; values are made up, and each component map is a subset of the real one.

/** Largest canonical JSON size, in bytes, of a component value kept inline (W9's INLINE_LIMIT). */
export const INLINE_LIMIT = 256;

/** JavaScript `undefined` in the tagged encoding. */
const UNDEFINED: JsonValue = { $js: 'undefined' };

const UPPER_BOUND = 'upper-bound model, not a real vendor ID';
const CCS26 =
  "Ritter et al., CCS 2026, fingerprinting.study appendix, 'Fingerprinter modeling' table";
const WWW26 = 'Luo, Ritter, Savage, Voelker, WWW 2026, Figure 3 (browser attributes exfiltrated)';
const WWW26_MATCHING = 'Luo, Ritter, Savage, Voelker, WWW 2026, Table 3 and section 4';
const CCS26_URL = 'https://fingerprinting.study/appendix.html';
const WWW26_URL = 'https://www.sysnet.ucsd.edu/~voelker/pubs/server-fp-www26.pdf';
const FOXIO_URL = 'https://github.com/FoxIO-LLC/ja4';
const JA3_URL = 'https://github.com/salesforce/ja3';

interface NetworkAdapter {
  /** Key in the capture server's `derived/network.json`. */
  readonly key: 'ja4' | 'akamaiH2' | 'ja3' | 'ja3n' | 'peetprint' | 'p0f' | 'ja4t' | 'ja4h';
  readonly id: string;
  readonly signal: SignalId;
  readonly service: string;
  readonly license: string | null;
  readonly source: string;
  /** JA4+ method (FoxIO License 1.1): listed only when the deployment enables JA4+. */
  readonly ja4plus?: true;
}

/** W9's NETWORK_ADAPTERS, in report order. */
const NETWORK_ADAPTERS: readonly NetworkAdapter[] = [
  {
    key: 'ja4',
    id: 'ja4-v1',
    signal: 'net.tls.clienthello',
    service: 'JA4 (TLS client)',
    license: 'BSD-3-Clause',
    source: FOXIO_URL,
  },
  {
    key: 'akamaiH2',
    id: 'akamai-h2-v1',
    signal: 'net.http2.frames',
    service: 'Akamai HTTP/2 fingerprint',
    license: null,
    source: 'Passive Fingerprinting of HTTP/2 Clients (Akamai, Black Hat Europe 2017)',
  },
  {
    key: 'ja3',
    id: 'ja3-v1',
    signal: 'net.tls.clienthello',
    service: 'JA3',
    license: 'BSD-3-Clause',
    source: JA3_URL,
  },
  {
    key: 'ja3n',
    id: 'ja3n-v1',
    signal: 'net.tls.clienthello',
    service: 'JA3N (JA3 over sorted extensions)',
    license: 'BSD-3-Clause',
    source: JA3_URL,
  },
  {
    key: 'peetprint',
    id: 'peetprint-v1',
    signal: 'net.tls.clienthello',
    service: 'PeetPrint',
    license: null,
    source: 'https://github.com/pagpeter/TrackMe',
  },
  {
    key: 'p0f',
    id: 'p0f-v1',
    signal: 'net.tcp.syn',
    service: 'p0f v3 signature',
    license: null,
    source: 'https://lcamtuf.coredump.cx/p0f3/',
  },
  {
    key: 'ja4t',
    id: 'ja4t-v1',
    signal: 'net.tcp.syn',
    service: 'JA4T (TCP client)',
    license: 'FoxIO License 1.1',
    source: FOXIO_URL,
    ja4plus: true,
  },
  {
    key: 'ja4h',
    id: 'ja4h-v1',
    signal: 'net.http.headers',
    service: 'JA4H (HTTP client)',
    license: 'FoxIO License 1.1',
    source: FOXIO_URL,
    ja4plus: true,
  },
];

export interface AdapterInput {
  readonly persona: Persona;
  readonly net: NetworkLayer;
  readonly now: Date;
  /** The deployment computes the JA4+ methods (JA4T, JA4H). */
  readonly ja4plus: boolean;
  /** Random values that change with the visit when the browser adds per-call noise. */
  readonly client: (salt: string) => Rng;
  /** The long-lived first-party id; the server issues it only to visitors who contribute. */
  readonly firstPartyId: string | null;
}

/** A component value too large to spell out in sample data; reported as a digest. */
class Large {
  readonly bytes: number;
  readonly seed: string;
  constructor(bytes: number, seed: string) {
    this.bytes = bytes;
    this.seed = seed;
  }
}

type SampleValue = JsonValue | Large;

function stackRng(...parts: readonly (string | number | boolean)[]): Rng {
  return createRng(seedFrom(parts.join('|')));
}

/** Canonical JSON: keys sorted by UTF-16 code units, no whitespace, ECMAScript numbers. */
export function canonicalJson(value: JsonValue): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const members = Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key] ?? null)}`);
  return `{${members.join(',')}}`;
}

const isArray = (value: JsonValue): value is readonly JsonValue[] => Array.isArray(value);

const utf8Length = (text: string): number => new TextEncoder().encode(text).length;

/**
 * W9's `_compact`: values whose canonical JSON exceeds INLINE_LIMIT bytes become
 * `{"$digest", "bytes"}`. The sample cannot hash synchronously, so its digests are seeded random
 * hex; a real report carries the first 16 bytes of SHA-256(adapter id, 0x00, canonical JSON).
 */
function compact(
  adapterId: string,
  components: Readonly<Record<string, SampleValue>>,
): Record<string, JsonValue> {
  const out: Record<string, JsonValue> = {};
  for (const [name, value] of Object.entries(components)) {
    if (value instanceof Large) {
      out[name] = { $digest: stackRng(adapterId, name, value.seed).hex(32), bytes: value.bytes };
      continue;
    }
    const text = canonicalJson(value);
    const bytes = utf8Length(text);
    out[name] =
      bytes <= INLINE_LIMIT ? value : { $digest: stackRng(adapterId, name, text).hex(32), bytes };
  }
  return out;
}

/** `Date#getTimezoneOffset` for a time zone: minutes, positive west of UTC. */
function timezoneOffset(timeZone: string, at: Date): number {
  const name =
    new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'longOffset' })
      .formatToParts(at)
      .find((part) => part.type === 'timeZoneName')?.value ?? 'GMT';
  const match = /GMT([+-])(\d{2}):(\d{2})/.exec(name);
  if (!match) return 0;
  const minutes = Number(match[2]) * 60 + Number(match[3]);
  return match[1] === '+' ? -minutes : minutes;
}

function acceptLanguage(languages: readonly string[]): string {
  return languages
    .map((tag, i) => (i === 0 ? tag : `${tag};q=${Math.max(1, 10 - i) / 10}`))
    .join(',');
}

interface Traits {
  readonly mobile: boolean;
  readonly gecko: boolean;
  readonly webkit: boolean;
  readonly arm: boolean;
  readonly vendor: string;
  /** Salt for values that carry per-call render noise. */
  readonly noise: string;
}

function traits(persona: Persona, client: (salt: string) => Rng): Traits {
  const ua = persona.userAgent;
  const gecko = /Firefox\//.test(ua);
  const webkit = !gecko && /Version\/[\d.]+.*Safari\//.test(ua) && !/(Chrome|CriOS|Edg)\//.test(ua);
  return {
    mobile: /Mobile|Android|iPhone|iPad/.test(ua),
    gecko,
    webkit,
    arm: persona.audio !== 'blocked' && persona.audio.cpuClass === 'arm-neon',
    vendor: gecko ? '' : webkit ? 'Apple Computer, Inc.' : 'Google Inc.',
    noise: persona.canvasNoise === 'per-call' ? client('render-noise').hex(8) : '',
  };
}

function audioGaps(persona: Persona, component: string): AdapterGap[] {
  return persona.audio === 'blocked'
    ? [
        {
          signal: 'audio.offline.compressor',
          reason: 'unavailable',
          detail: 'not-collected',
          component,
        },
      ]
    : [];
}

interface Entry {
  readonly id: string;
  readonly target: AdapterTarget;
  readonly fidelity: AdapterResult['fidelity'];
  readonly layer: AdapterResult['layer'];
  readonly value: string;
  readonly missing: readonly AdapterGap[];
  readonly components: Readonly<Record<string, SampleValue>>;
  readonly notes: readonly string[];
}

/** W9's `_result`: any missing input leaves the value out. */
function entry(e: Entry): AdapterResult {
  return {
    id: e.id,
    target: e.target,
    fidelity: e.fidelity,
    layer: e.layer,
    value: e.missing.length > 0 ? null : e.value,
    missing: e.missing,
    components: compact(e.id, e.components),
    notes: e.notes,
  };
}

function clientAdapters(input: AdapterInput, x: Traits): AdapterResult[] {
  const { persona: p, client } = input;
  const big = (bytes: number, salt = ''): Large => new Large(bytes, `${p.id}|${salt}`);
  const sumAbs = p.audio === 'blocked' ? null : p.audio.sumAbs;
  const offset = timezoneOffset(p.timeZone, input.now);
  const hours = String(Math.abs(offset / 60)).padStart(2, '0');
  const fingerprintjs: Record<string, SampleValue> = {
    fonts: [...p.fonts],
    domBlockers: UNDEFINED,
    screenFrame: [0, 0, p.screen[1] - p.availableScreen[1], 0],
    canvas: big(21_300, x.noise),
    osCpu: x.gecko ? p.platform : UNDEFINED,
    languages: [[...p.languages]],
    colorDepth: 24,
    deviceMemory: p.deviceMemory ?? UNDEFINED,
    screenResolution: [p.screen[0], p.screen[1]],
    hardwareConcurrency: p.hardwareConcurrency ?? UNDEFINED,
    timezone: p.timeZone,
    platform: p.platform,
    plugins: x.mobile ? [] : big(612),
    touchSupport: { maxTouchPoints: x.mobile ? 5 : 0, touchEvent: x.mobile, touchStart: x.mobile },
    vendor: x.vendor,
    cpuClass: UNDEFINED,
    math: big(707),
    architecture: x.arm ? 127 : 255,
    pdfViewerEnabled: !x.mobile,
  };
  if (sumAbs !== null) fingerprintjs.audio = sumAbs;
  const thumbmark = stackRng('thumbmark', p.id);
  return [
    entry({
      id: 'fingerprintjs-v1',
      target: {
        service: 'FingerprintJS (open source)',
        version: '5.3.0',
        license: 'MIT',
        source: 'npm:@fingerprintjs/fingerprintjs@5.3.0',
      },
      fidelity: 'A',
      layer: 'client',
      value: client('fingerprintjs').hex(32),
      missing: audioGaps(p, 'audio'),
      components: fingerprintjs,
      notes: [
        'Open-source FingerprintJS visitorId only; Fingerprint Pro identifiers are server-side state and are not reproduced (fidelity D).',
      ],
    }),
    entry({
      id: 'thumbmarkjs-v1',
      target: {
        service: 'ThumbmarkJS',
        version: '1.13.0',
        license: 'MIT',
        source: 'npm:@thumbmarkjs/thumbmarkjs@1.13.0',
      },
      fidelity: 'A',
      layer: 'client',
      value: client('thumbmarkjs').hex(32),
      missing: [],
      components: {
        audio:
          sumAbs === null
            ? UNDEFINED
            : { sampleHash: sumAbs * 9.4237, maxChannels: 2, channelCountMode: 'max' },
        canvas: { commonPixelsHash: client('thumbmark-canvas').hex(32) },
        fonts: big(1_180),
        hardware: big(266),
        locales: { languages: p.languages[0] ?? '', timezone: p.timeZone },
        math: big(281),
        plugins: x.mobile ? { plugins: [] } : big(318),
        screen: big(340),
        system: big(349),
        webgl: { commonPixelsHash: thumbmark.hex(32) },
        webrtc: p.webrtc === 'blocked' ? { supported: false } : big(290),
        speech: {
          details: { voiceCount: thumbmark.int(0, 180), voicesHash: thumbmark.hex(32) },
          hash: thumbmark.hex(32),
        },
      },
      notes: [
        "Client-side thumbmark with default options (stabilize: private, iframe); the paid API's visitorId is server-side state and is not reproduced (fidelity D).",
      ],
    }),
    entry({
      id: 'clientjs-v1',
      target: {
        service: 'ClientJS',
        version: '0.2.1',
        license: 'Apache-2.0',
        source: 'npm:clientjs@0.2.1',
      },
      fidelity: 'A',
      layer: 'client',
      value: String(client('clientjs').int(0, 0xffffffff)),
      missing: [],
      components: {
        userAgent: p.userAgent,
        screenPrint: `Current Resolution: ${p.screen[0]}x${p.screen[1]}, Available Resolution: ${p.availableScreen[0]}x${p.availableScreen[1]}, Color Depth: 24, Device XDPI: undefined, Device YDPI: undefined`,
        plugins: x.mobile
          ? ''
          : 'PDF Viewer, Chrome PDF Viewer, Chromium PDF Viewer, Microsoft Edge PDF Viewer, WebKit built-in PDF',
        fonts: p.fonts.join(', '),
        localStorage: true,
        sessionStorage: true,
        timeZone: `${offset > 0 ? '-' : '+'}${hours}`,
        language: p.languages[0] ?? '',
        systemLanguage: UNDEFINED,
        cookies: true,
        canvasPrint: big(9_874, x.noise),
      },
      notes: [],
    }),
  ];
}

function networkValues(input: AdapterInput): Record<NetworkAdapter['key'], string | null> {
  const { persona: p, net } = input;
  const tls = net.tls.status === 'ok' ? net.tls.value : null;
  const h2 = net.http2.status === 'ok' ? net.http2.value : null;
  const tcp = net.tcp.status === 'ok' ? net.tcp.value : null;
  const stack = stackRng('network-adapters', p.tls.prefix, p.tls.family);
  const ja3n = stack.hex(32);
  const peetprint = stack.hex(32);
  const lang = (p.languages[0] ?? '').replace('-', '').toLowerCase().padEnd(4, '0').slice(0, 4);
  const headers = String(stack.int(9, 16)).padStart(2, '0');
  const ja4h = `ge${h2 ? '20' : '11'}cn${headers}${lang}_${stack.hex(12)}_${stack.hex(12)}_${stack.hex(12)}`;
  return {
    ja4: tls?.ja4 ?? null,
    akamaiH2: h2?.akamai ?? null,
    ja3: tls?.ja3 ?? null,
    ja3n: tls ? ja3n : null,
    peetprint: tls ? peetprint : null,
    p0f: tcp?.p0f ?? null,
    ja4t: tcp?.ja4t ?? null,
    ja4h,
  };
}

/** W9's `_network_entries`: one entry per method the deployment runs, value or not. */
function networkAdapters(input: AdapterInput): AdapterResult[] {
  const values = networkValues(input);
  return NETWORK_ADAPTERS.filter((a) => input.ja4plus || !a.ja4plus).map((a): AdapterResult => {
    const value = values[a.key];
    return {
      id: a.id,
      target: { service: a.service, version: a.id, license: a.license, source: a.source },
      fidelity: 'A',
      layer: 'network',
      value,
      missing:
        value === null ? [{ signal: a.signal, reason: 'unavailable', detail: 'not-computed' }] : [],
      components: {},
      notes: [],
    };
  });
}

function modelAdapters(input: AdapterInput, x: Traits): AdapterResult[] {
  const { persona: p, client } = input;
  const big = (bytes: number, salt = ''): Large => new Large(bytes, `${p.id}|${salt}`);
  const sumAbs = p.audio === 'blocked' ? null : p.audio.sumAbs;
  const offset = timezoneOffset(p.timeZone, input.now);
  const touchPoints = x.mobile ? 5 : 0;
  // A feature the browser lacks is a value, not a gap: its measurements are `undefined`.
  const webgpu: Record<string, SampleValue> = p.gpu.webgpu
    ? { 'WebGPU Fallback Adapter': false, 'WebGPU Missing Features': big(412) }
    : { 'WebGPU Fallback Adapter': UNDEFINED, 'WebGPU Missing Features': UNDEFINED };
  const audio: Record<string, SampleValue> = sumAbs === null ? {} : { 'Audio Fingerprint': sumAbs };
  const ccs26 = (service: string, measurements: number): AdapterTarget => ({
    service: `${service} (measurement-set model)`,
    version: `CCS 2026 model, ${measurements} measurements`,
    license: null,
    source: CCS26_URL,
  });
  const www26 = (service: string): AdapterTarget => ({
    service: `${service} (measurement-set model)`,
    version: 'WWW 2026 Figure 3',
    license: null,
    source: WWW26_URL,
  });
  const webglStrings = {
    vendor: 'WebKit',
    renderer: 'WebKit WebGL',
    unmaskedVendor: p.gpu.vendor,
    unmaskedRenderer: p.gpu.renderer,
    shadingLanguageVersion: 'WebGL GLSL ES 1.0',
    version: 'WebGL 1.0',
  };
  const address = input.net.ip.status === 'ok' ? input.net.ip.value.address : null;
  return [
    entry({
      id: 'fingerprint-pro-model-v1',
      target: ccs26('Fingerprint Pro', 82),
      fidelity: 'B',
      layer: 'model',
      value: client('fingerprint-pro-model').hex(32),
      missing: audioGaps(p, 'Audio Fingerprint'),
      components: {
        ...audio,
        'FPJS Canvas Image 1': big(14_022, x.noise),
        'FPJS Canvas Image 2': big(30_871, x.noise),
        'CPU Count': p.hardwareConcurrency ?? UNDEFINED,
        'Timezone Name': p.timeZone,
        'Timezone Offset': offset,
        'Accept-Language': acceptLanguage(p.languages),
        Platform: p.platform,
        'Available Res.': { availWidth: p.availableScreen[0], availHeight: p.availableScreen[1] },
        'Color Depth': 24,
        'Screen Res.': { width: p.screen[0], height: p.screen[1] },
        'Pixel Ratio': p.devicePixelRatio,
        'User Agent': p.userAgent,
        'WebGL Renderer': { renderer: p.gpu.renderer },
        'WebGL Vendor': { vendor: p.gpu.vendor },
        ...webgpu,
      },
      notes: [UPPER_BOUND, `source: ${CCS26}`],
    }),
    entry({
      id: 'signifyd-model-v1',
      target: ccs26('Signifyd', 82),
      fidelity: 'B',
      layer: 'model',
      value: client('signifyd-model').hex(32),
      missing: audioGaps(p, 'Audio Compressor Gain'),
      components: {
        ...(sumAbs === null ? {} : { 'Audio Compressor Gain': -20.538288116455078 }),
        'Audio variants': big(2_806),
        'Canvas images': big(65_118, x.noise),
        'CSS System Colors': big(1_032),
        'CSS System Fonts': big(486),
        'Probed fonts': [...p.fonts],
        'Max Touch Points': touchPoints,
        'CPU Count': p.hardwareConcurrency ?? UNDEFINED,
        'Timezone Name': p.timeZone,
        'Accept-Language': acceptLanguage(p.languages),
        Platform: p.platform,
        'Pixel Ratio': p.devicePixelRatio,
        'User Agent': p.userAgent,
        ...webgpu,
      },
      notes: [UPPER_BOUND, `source: ${CCS26}`],
    }),
    entry({
      id: 'akamai-bot-manager-model-v1',
      target: ccs26('Akamai Bot Manager', 16),
      fidelity: 'B',
      layer: 'model',
      value: client('akamai-bot-manager-model').hex(32),
      missing: [],
      components: {
        'Accept-Language': acceptLanguage(p.languages),
        'FPJS Canvas Image 1': big(14_022, x.noise),
        'Available Res.': { availWidth: p.availableScreen[0], availHeight: p.availableScreen[1] },
        'Timezone Offset': offset,
        'CPU Count': p.hardwareConcurrency ?? UNDEFINED,
        'User Agent': p.userAgent,
        'Max Touch Points': touchPoints,
        'Do Not Track': x.gecko ? 'unspecified' : null,
        'FPJS Canvas Image 2': big(30_871, x.noise),
        'Screen Res.': { width: p.screen[0], height: p.screen[1] },
        'Cookies Enabled': true,
        'navigator.languages': [...p.languages],
        'Color Depth': 24,
        Platform: p.platform,
        'OS/CPU String': x.gecko ? p.platform : UNDEFINED,
        'Pixel Depth': 24,
      },
      notes: [UPPER_BOUND, `source: ${CCS26}`],
    }),
    entry({
      id: 'human-security-model-v1',
      target: www26('HUMAN Security'),
      fidelity: 'B',
      layer: 'model',
      value: client('human-security-model').hex(32),
      missing: audioGaps(p, 'AudioContext.getChannelData'),
      components: {
        'WebGL strings': webglStrings,
        'WebGL SupportedExtensions': big(1_206),
        'WebGL parameters': big(2_419),
        Navigator: {
          userAgent: p.userAgent,
          platform: p.platform,
          language: p.languages[0] ?? '',
          hardwareConcurrency: p.hardwareConcurrency ?? UNDEFINED,
        },
        Screen: { width: p.screen[0], height: p.screen[1], colorDepth: 24 },
        'Window storage APIs': { indexedDB: true, localStorage: true, sessionStorage: true },
        'AudioContext.getChannelData': big(18_340),
      },
      notes: [UPPER_BOUND, `source: ${WWW26}`],
    }),
    entry({
      id: 'sift-science-model-v1',
      target: www26('Sift Science'),
      fidelity: 'B',
      layer: 'model',
      value: client('sift-science-model').hex(32),
      missing: [],
      components: {
        Screen: { height: p.screen[1], width: p.screen[0], colorDepth: 24 },
        Navigator: {
          userAgent: p.userAgent,
          productSub: x.gecko ? '20100101' : '20030107',
          vendor: x.vendor,
          vendorSub: '',
          language: p.languages[0] ?? '',
          cpuClass: UNDEFINED,
        },
        hardwareConcurrency: p.hardwareConcurrency ?? UNDEFINED,
        javaEnabled: false,
        maxTouchPoints: touchPoints,
        'webGL extensions': big(1_206),
        'webGL context parameters': big(2_419),
        'Canvas readouts': big(18_112, x.noise),
      },
      notes: [UPPER_BOUND, `source: ${WWW26}`],
    }),
    entry({
      id: 'fingerprint-pro-matching-v1',
      target: {
        service: 'Fingerprint Pro (matching-policy model)',
        version: 'WWW 2026 observations (2025 experiments)',
        license: null,
        source: WWW26_URL,
      },
      fidelity: 'C',
      layer: 'model',
      value: `model-${stackRng('matching', p.id).hex(16)}`,
      // The model needs the first-party id, which only contributing visitors have.
      missing: input.firstPartyId
        ? []
        : [
            {
              signal: 'storage.persistence-audit',
              reason: 'unavailable',
              detail: 'not-issued',
              field: 'firstPartyId',
              component: 'cookie',
            },
          ],
      components: {
        attributes: big(3_912),
        ip: address,
        cookie: input.firstPartyId,
        // The SDK cannot tell private mode yet: null is neither a gap nor a detection.
        privateMode: null,
      },
      notes: [
        'behaviour model of observed matching, not a real vendor ID',
        `source: ${WWW26_MATCHING}`,
      ],
    }),
  ];
}

/** The report's `adapters[]`: client, network, then model entries (B before C). */
export function sampleAdapters(input: AdapterInput): AdapterResult[] {
  const x = traits(input.persona, input.client);
  return [...clientAdapters(input, x), ...networkAdapters(input), ...modelAdapters(input, x)];
}
