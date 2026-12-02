import type { SignalId } from '@nunchi/sdk';
import type {
  AudioCpuClass,
  ConnectionType,
  NoiseVerdict,
  OsFamily,
  RevisitOutcome,
  Severity,
  SystemColor,
  VerdictKind,
} from '../data/model.js';

// Sample browsers for the demo and its tests. Every value is made up or public knowledge (default
// strings that browsers report), and every address is from a documentation range (RFC 5737,
// RFC 3849, RFC 5398). No real visitor data.

export const PERSONA_IDS = [
  'windows-chrome',
  'macos-safari',
  'linux-firefox',
  'android-chrome',
  'ios-safari',
  'brave-vpn',
  'headless-bot',
  'antidetect',
] as const;
export type PersonaId = (typeof PERSONA_IDS)[number];

export function isPersonaId(value: string): value is PersonaId {
  return (PERSONA_IDS as readonly string[]).includes(value);
}

export interface RuleHit {
  readonly kind: VerdictKind;
  readonly ruleId: string;
  readonly severity: Severity;
  readonly signals: readonly SignalId[];
  readonly params: Readonly<Record<string, string | number | boolean>>;
  readonly summary: string;
  readonly labels: readonly string[];
}

export interface Persona {
  readonly id: PersonaId;
  readonly os: OsFamily;
  readonly browser: string;
  readonly userAgent: string;
  readonly platform: string;
  readonly languages: readonly string[];
  readonly timeZone: string;
  readonly screen: readonly [number, number];
  readonly availableScreen: readonly [number, number];
  readonly devicePixelRatio: number;
  readonly hardwareConcurrency: number | null;
  readonly deviceMemory: number | null;
  readonly ip: {
    readonly version: 4 | 6;
    readonly connection: ConnectionType;
    readonly asn: number;
    readonly asOrg: string;
    readonly country: string;
  };
  readonly tls: {
    readonly prefix: string;
    readonly family: string;
    readonly alpn: readonly string[];
    readonly postQuantum: boolean;
  };
  /** null: the connection did not use HTTP/2. */
  readonly http2: { readonly akamai: string; readonly family: string } | null;
  /** null: SYN capture unavailable for this connection. */
  readonly tcp: {
    readonly initialTtl: number;
    readonly hops: number;
    readonly mss: number;
    readonly windowSize: number;
    readonly options: string;
    readonly scale: number;
    readonly osGuess: OsFamily | 'unknown';
    readonly p0f: string | null;
  } | null;
  readonly dns: {
    readonly operator: string | null;
    readonly asOrg: string;
    readonly country: string;
    readonly ecs: boolean;
    readonly dnssec: boolean;
  };
  readonly webrtc:
    | {
        readonly exposesPublicIp: boolean;
        readonly matchesHttpIp: boolean;
        readonly local: 'mdns' | 'private-ip' | 'none';
      }
    | 'blocked';
  readonly fonts: readonly string[];
  readonly gpu: {
    readonly vendor: string | null;
    readonly renderer: string | null;
    readonly webgpu: { readonly vendor: string; readonly architecture: string } | null;
    readonly software: boolean;
  };
  readonly canvasNoise: NoiseVerdict;
  readonly audio:
    | { readonly sumAbs: number; readonly cpuClass: AudioCpuClass; readonly stable: boolean }
    | 'blocked';
  readonly systemColors: readonly SystemColor[];
  readonly rules: readonly RuleHit[];
  /** Browsers in the sample cohort that share this persona's exact fingerprint. */
  readonly matches: number;
  /** How a second visit from a private window would be judged. */
  readonly revisit: RevisitOutcome;
}

const CHROME_TLS = {
  prefix: 't13d1516h2',
  family: 'Chromium 131+',
  alpn: ['h2', 'http/1.1'],
  postQuantum: true,
} as const;
const SAFARI_TLS = {
  prefix: 't13d2014h2',
  family: 'Safari 18+',
  alpn: ['h2', 'http/1.1'],
  postQuantum: true,
} as const;
const FIREFOX_TLS = {
  prefix: 't13d1717h2',
  family: 'Firefox 132+',
  alpn: ['h2', 'http/1.1'],
  postQuantum: true,
} as const;

const CHROME_H2 = {
  akamai: '1:65536;2:0;4:6291456;6:262144|15663105|0|m,a,s,p',
  family: 'Chromium',
} as const;
const SAFARI_H2 = {
  akamai: '2:0;3:100;4:2097152;9:1|10420225|0|m,s,a,p',
  family: 'Safari',
} as const;
const FIREFOX_H2 = {
  akamai: '1:65536;2:0;4:131072;5:16384|12517377|0|m,p,a,s',
  family: 'Firefox',
} as const;

const WINDOWS_TCP = {
  initialTtl: 128,
  hops: 13,
  mss: 1460,
  windowSize: 64240,
  options: '2-4-8-1-3',
  scale: 8,
  osGuess: 'windows',
  p0f: 's:win:Windows:NT kernel',
} as const;
const LINUX_TCP = {
  initialTtl: 64,
  hops: 11,
  mss: 1460,
  windowSize: 64240,
  options: '2-4-8-1-3',
  scale: 7,
  osGuess: 'linux',
  p0f: 's:unix:Linux:3.11 and newer',
} as const;
const APPLE_TCP = {
  initialTtl: 64,
  hops: 9,
  mss: 1440,
  windowSize: 65535,
  options: '2-1-3-1-1-8-4-0-0',
  scale: 6,
  osGuess: 'macos',
  p0f: 's:unix:Mac OS X:10.x',
} as const;

const WINDOWS_FONTS = [
  'Arial',
  'Bahnschrift',
  'Calibri',
  'Cambria',
  'Cambria Math',
  'Candara',
  'Consolas',
  'Constantia',
  'Corbel',
  'Courier New',
  'Ebrima',
  'Franklin Gothic',
  'Gabriola',
  'Gadugi',
  'Georgia',
  'Malgun Gothic',
  'Segoe Print',
  'Segoe UI',
  'Segoe UI Emoji',
  'Sitka',
  'Sylfaen',
  'Tahoma',
  'Verdana',
];
const APPLE_FONTS = ['Apple SD Gothic Neo', 'Helvetica Neue', 'Menlo', 'Times', 'Courier'];
const LINUX_FONTS = ['DejaVu Sans', 'DejaVu Serif', 'Liberation Mono', 'Liberation Sans'];
const ANDROID_FONTS = [
  'Roboto',
  'Noto Sans CJK KR',
  'Noto Color Emoji',
  'Cutive Mono',
  'Coming Soon',
];

const BASE_COLORS: Readonly<Record<string, string>> = {
  AccentColor: 'rgb(0, 120, 212)',
  AccentColorText: 'rgb(255, 255, 255)',
  ButtonFace: 'rgb(240, 240, 240)',
  ButtonText: 'rgb(0, 0, 0)',
  Canvas: 'rgb(255, 255, 255)',
  CanvasText: 'rgb(0, 0, 0)',
  Field: 'rgb(255, 255, 255)',
  GrayText: 'rgb(109, 109, 109)',
  Highlight: 'rgb(0, 120, 215)',
  HighlightText: 'rgb(255, 255, 255)',
  LinkText: 'rgb(0, 102, 204)',
  Mark: 'rgb(255, 255, 0)',
  SelectedItem: 'rgb(0, 120, 215)',
  VisitedText: 'rgb(85, 26, 139)',
};

function colors(overrides: Readonly<Record<string, string>> = {}): SystemColor[] {
  return Object.entries({ ...BASE_COLORS, ...overrides }).map(([keyword, value]) => ({
    keyword,
    value,
  }));
}

const rule = (
  kind: VerdictKind,
  ruleId: string,
  severity: Severity,
  signals: readonly SignalId[],
  params: RuleHit['params'],
  summary: string,
  labels: readonly string[] = [],
): RuleHit => ({ kind, ruleId, severity, signals, params, summary, labels });

const CHROME_WIN_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36';

export const PERSONAS: { readonly [K in PersonaId]: Persona } = {
  'windows-chrome': {
    id: 'windows-chrome',
    os: 'windows',
    browser: 'Chrome 143',
    userAgent: CHROME_WIN_UA,
    platform: 'Win32',
    languages: ['ko-KR', 'ko', 'en-US', 'en'],
    timeZone: 'Asia/Seoul',
    screen: [1920, 1080],
    availableScreen: [1920, 1032],
    devicePixelRatio: 1,
    hardwareConcurrency: 16,
    deviceMemory: 8,
    ip: {
      version: 4,
      connection: 'residential',
      asn: 64500,
      asOrg: 'Example Broadband',
      country: 'KR',
    },
    tls: CHROME_TLS,
    http2: CHROME_H2,
    tcp: WINDOWS_TCP,
    dns: { operator: null, asOrg: 'Example Broadband', country: 'KR', ecs: false, dnssec: false },
    webrtc: { exposesPublicIp: true, matchesHttpIp: true, local: 'mdns' },
    fonts: WINDOWS_FONTS,
    gpu: {
      vendor: 'Google Inc. (NVIDIA)',
      renderer:
        'ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 (0x00002504) Direct3D11 vs_5_0 ps_5_0, D3D11)',
      webgpu: { vendor: 'nvidia', architecture: 'ampere' },
      software: false,
    },
    canvasNoise: 'none',
    audio: { sumAbs: 124.04347527516074, cpuClass: 'x64-fma', stable: true },
    systemColors: colors(),
    rules: [],
    matches: 0,
    revisit: 'same-visitor',
  },
  'macos-safari': {
    id: 'macos-safari',
    os: 'macos',
    browser: 'Safari 26',
    userAgent:
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Safari/605.1.15',
    platform: 'MacIntel',
    languages: ['en-US'],
    timeZone: 'America/Los_Angeles',
    screen: [1512, 982],
    availableScreen: [1512, 944],
    devicePixelRatio: 2,
    hardwareConcurrency: 8,
    deviceMemory: null,
    ip: {
      version: 6,
      connection: 'residential',
      asn: 64501,
      asOrg: 'Example Fiber',
      country: 'US',
    },
    tls: SAFARI_TLS,
    http2: SAFARI_H2,
    tcp: APPLE_TCP,
    dns: { operator: null, asOrg: 'Example Fiber', country: 'US', ecs: false, dnssec: true },
    webrtc: { exposesPublicIp: true, matchesHttpIp: true, local: 'mdns' },
    fonts: APPLE_FONTS,
    gpu: {
      vendor: 'Apple Inc.',
      renderer: 'Apple GPU',
      webgpu: { vendor: 'apple', architecture: 'metal-3' },
      software: false,
    },
    canvasNoise: 'per-call',
    audio: { sumAbs: 124.0434752751607, cpuClass: 'arm-neon', stable: false },
    systemColors: colors({
      AccentColor: 'rgb(0, 122, 255)',
      ButtonFace: 'rgb(255, 255, 255)',
      GrayText: 'rgb(128, 128, 128)',
      Highlight: 'rgb(179, 215, 255)',
      HighlightText: 'rgb(0, 0, 0)',
      LinkText: 'rgb(0, 0, 238)',
      SelectedItem: 'rgb(0, 99, 225)',
    }),
    rules: [
      rule(
        'privacy',
        'render-noise',
        'info',
        ['render.canvas2d', 'audio.offline.compressor'],
        { scope: 'per-call', runs: 2 },
        'Canvas and audio readbacks differed between two identical runs: per-call noise.',
        ['safari-afp'],
      ),
    ],
    matches: 3,
    revisit: 'probable-link',
  },
  'linux-firefox': {
    id: 'linux-firefox',
    os: 'linux',
    browser: 'Firefox 146',
    userAgent: 'Mozilla/5.0 (X11; Linux x86_64; rv:146.0) Gecko/20100101 Firefox/146.0',
    platform: 'Linux x86_64',
    languages: ['de-DE', 'de', 'en-US', 'en'],
    timeZone: 'Europe/Berlin',
    screen: [2560, 1440],
    availableScreen: [2560, 1440],
    devicePixelRatio: 1,
    hardwareConcurrency: 8,
    deviceMemory: null,
    ip: { version: 4, connection: 'business', asn: 64502, asOrg: 'Example Telecom', country: 'DE' },
    tls: FIREFOX_TLS,
    http2: FIREFOX_H2,
    tcp: LINUX_TCP,
    dns: { operator: 'Quad9', asOrg: 'Example Anycast', country: 'DE', ecs: false, dnssec: true },
    webrtc: { exposesPublicIp: true, matchesHttpIp: true, local: 'mdns' },
    fonts: LINUX_FONTS,
    gpu: {
      vendor: 'AMD',
      renderer: 'Radeon R9 200 Series',
      webgpu: null,
      software: false,
    },
    canvasNoise: 'per-site',
    audio: { sumAbs: 124.04347527516074, cpuClass: 'x64-fma', stable: true },
    systemColors: colors({
      AccentColor: 'rgb(53, 132, 228)',
      Highlight: 'rgb(53, 132, 228)',
      SelectedItem: 'rgb(53, 132, 228)',
      ButtonFace: 'rgb(233, 233, 237)',
    }),
    rules: [
      rule(
        'privacy',
        'render-noise',
        'info',
        ['render.canvas2d'],
        { scope: 'per-site', runs: 2 },
        'Canvas readback carries noise that is stable on this site only.',
        ['firefox-fpp'],
      ),
      rule(
        'privacy',
        'standardized-values',
        'info',
        ['render.fonts', 'render.webgl-params'],
        { fonts: 4, renderer: 'Radeon R9 200 Series' },
        'Font list and WebGL renderer match Firefox fingerprinting-protection defaults.',
        ['firefox-fpp'],
      ),
    ],
    matches: 41,
    revisit: 'probable-link',
  },
  'android-chrome': {
    id: 'android-chrome',
    os: 'android',
    browser: 'Chrome 143',
    userAgent:
      'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36',
    platform: 'Linux armv81',
    languages: ['ko-KR', 'ko'],
    timeZone: 'Asia/Seoul',
    screen: [412, 915],
    availableScreen: [412, 915],
    devicePixelRatio: 2.625,
    hardwareConcurrency: 8,
    deviceMemory: 8,
    ip: { version: 4, connection: 'mobile', asn: 64503, asOrg: 'Example Mobile', country: 'KR' },
    tls: CHROME_TLS,
    http2: CHROME_H2,
    tcp: { ...LINUX_TCP, hops: 14, mss: 1400, windowSize: 65535, osGuess: 'android' },
    dns: {
      operator: 'Google Public DNS',
      asOrg: 'Example Anycast',
      country: 'KR',
      ecs: true,
      dnssec: true,
    },
    webrtc: { exposesPublicIp: true, matchesHttpIp: true, local: 'mdns' },
    fonts: ANDROID_FONTS,
    gpu: {
      vendor: 'Qualcomm',
      renderer: 'Adreno (TM) 740',
      webgpu: { vendor: 'qualcomm', architecture: 'adreno-7xx' },
      software: false,
    },
    canvasNoise: 'none',
    audio: { sumAbs: 124.04344968475198, cpuClass: 'arm-neon', stable: true },
    systemColors: colors({
      AccentColor: 'rgb(103, 80, 164)',
      Highlight: 'rgb(208, 188, 255)',
      HighlightText: 'rgb(0, 0, 0)',
      SelectedItem: 'rgb(103, 80, 164)',
    }),
    rules: [],
    matches: 12,
    revisit: 'same-visitor',
  },
  'ios-safari': {
    id: 'ios-safari',
    os: 'ios',
    browser: 'Safari 26',
    userAgent:
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Mobile/15E148 Safari/604.1',
    platform: 'iPhone',
    languages: ['ko-KR'],
    timeZone: 'Asia/Seoul',
    screen: [393, 852],
    availableScreen: [393, 852],
    devicePixelRatio: 3,
    hardwareConcurrency: 4,
    deviceMemory: null,
    ip: { version: 6, connection: 'mobile', asn: 64503, asOrg: 'Example Mobile', country: 'KR' },
    tls: SAFARI_TLS,
    http2: SAFARI_H2,
    tcp: { ...APPLE_TCP, osGuess: 'ios' },
    dns: { operator: null, asOrg: 'Example Mobile', country: 'KR', ecs: false, dnssec: false },
    webrtc: { exposesPublicIp: true, matchesHttpIp: true, local: 'mdns' },
    fonts: APPLE_FONTS.slice(0, 3),
    gpu: { vendor: 'Apple Inc.', renderer: 'Apple GPU', webgpu: null, software: false },
    canvasNoise: 'per-call',
    audio: { sumAbs: 124.0434752751608, cpuClass: 'arm-neon', stable: false },
    systemColors: colors({
      AccentColor: 'rgb(0, 122, 255)',
      Highlight: 'rgb(0, 122, 255)',
      SelectedItem: 'rgb(0, 122, 255)',
    }),
    rules: [
      rule(
        'privacy',
        'render-noise',
        'info',
        ['render.canvas2d', 'audio.offline.compressor'],
        { scope: 'per-call', runs: 2 },
        'Canvas and audio readbacks differed between two identical runs: per-call noise.',
        ['safari-afp'],
      ),
    ],
    matches: 57,
    revisit: 'probable-link',
  },
  'brave-vpn': {
    id: 'brave-vpn',
    os: 'windows',
    browser: 'Brave 1.97',
    userAgent: CHROME_WIN_UA,
    platform: 'Win32',
    languages: ['en-US', 'en'],
    timeZone: 'Asia/Seoul',
    screen: [1920, 1080],
    availableScreen: [1920, 1032],
    devicePixelRatio: 1,
    hardwareConcurrency: 8,
    deviceMemory: 8,
    ip: { version: 4, connection: 'vpn', asn: 64510, asOrg: 'Example Hosting', country: 'NL' },
    tls: CHROME_TLS,
    http2: CHROME_H2,
    tcp: { ...LINUX_TCP, mss: 1380, hops: 6 },
    dns: { operator: null, asOrg: 'Example Broadband', country: 'KR', ecs: false, dnssec: false },
    webrtc: 'blocked',
    fonts: WINDOWS_FONTS.filter((_, i) => i % 3 === 0),
    gpu: {
      vendor: 'Google Inc. (NVIDIA)',
      renderer: 'ANGLE (NVIDIA)',
      webgpu: null,
      software: false,
    },
    canvasNoise: 'per-site',
    audio: { sumAbs: 124.04347657808103, cpuClass: 'unknown', stable: true },
    systemColors: colors(),
    rules: [
      rule(
        'privacy',
        'render-noise',
        'info',
        ['render.canvas2d', 'audio.offline.compressor'],
        { scope: 'per-site', runs: 2 },
        'Canvas and audio carry noise seeded per site and session.',
        ['brave-farbling'],
      ),
      rule(
        'privacy',
        'timezone-vs-geoip',
        'low',
        ['env.intl', 'net.ip.intel'],
        { timeZone: 'Asia/Seoul', ipCountry: 'NL' },
        'Browser time zone Asia/Seoul does not match the IP location NL.',
        ['vpn'],
      ),
      rule(
        'privacy',
        'dns-country-vs-ip',
        'low',
        ['net.dns.resolver', 'net.ip.intel'],
        { resolverCountry: 'KR', ipCountry: 'NL' },
        'The DNS resolver is in KR while the connection comes from NL.',
        ['vpn'],
      ),
      rule(
        'privacy',
        'small-mss-datacenter',
        'low',
        ['net.tcp.syn', 'net.ip.intel'],
        { mss: 1380, asOrg: 'Example Hosting' },
        'MSS 1380 suggests a tunnel, and the address belongs to a hosting provider.',
        ['vpn'],
      ),
      rule(
        'spoofing',
        'tcp-ttl-os-vs-ua',
        'info',
        ['net.tcp.syn', 'env.navigator'],
        { tcpOs: 'Linux', ttl: 64, uaOs: 'Windows' },
        'The TCP handshake looks like Linux (initial TTL 64), the User-Agent claims Windows; consistent with a VPN exit.',
        ['vpn'],
      ),
    ],
    matches: 0,
    revisit: 'probable-link',
  },
  'headless-bot': {
    id: 'headless-bot',
    os: 'linux',
    browser: 'HeadlessChrome 143',
    userAgent:
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/143.0.0.0 Safari/537.36',
    platform: 'Linux x86_64',
    languages: ['en-US'],
    timeZone: 'UTC',
    screen: [800, 600],
    availableScreen: [800, 600],
    devicePixelRatio: 1,
    hardwareConcurrency: 2,
    deviceMemory: 2,
    ip: { version: 4, connection: 'datacenter', asn: 64511, asOrg: 'Example Cloud', country: 'US' },
    tls: CHROME_TLS,
    http2: CHROME_H2,
    tcp: LINUX_TCP,
    dns: {
      operator: 'Google Public DNS',
      asOrg: 'Example Anycast',
      country: 'US',
      ecs: true,
      dnssec: true,
    },
    webrtc: { exposesPublicIp: true, matchesHttpIp: true, local: 'none' },
    fonts: LINUX_FONTS.slice(0, 2),
    gpu: {
      vendor: 'Google Inc. (Google)',
      renderer:
        'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)',
      webgpu: null,
      software: true,
    },
    canvasNoise: 'none',
    audio: { sumAbs: 124.04347527516074, cpuClass: 'x64-fma', stable: true },
    systemColors: colors({ AccentColor: 'rgb(26, 115, 232)', Highlight: 'rgb(26, 115, 232)' }),
    rules: [
      rule(
        'bot',
        'automation-traces',
        'high',
        ['ext.automation'],
        { trace: 'navigator.webdriver' },
        'navigator.webdriver is true.',
        ['webdriver'],
      ),
      rule(
        'bot',
        'headless-user-agent',
        'high',
        ['env.navigator'],
        { token: 'HeadlessChrome' },
        'The User-Agent contains HeadlessChrome.',
        ['headless-chrome'],
      ),
      rule(
        'bot',
        'software-renderer',
        'medium',
        ['render.webgl-params'],
        { renderer: 'SwiftShader' },
        'WebGL renders in software (SwiftShader), typical of servers and headless browsers.',
        ['headless-chrome'],
      ),
      rule(
        'bot',
        'datacenter-ip',
        'low',
        ['net.ip.intel'],
        { asOrg: 'Example Cloud' },
        'The address belongs to a cloud provider.',
        ['datacenter'],
      ),
    ],
    matches: 812,
    revisit: 'same-visitor',
  },
  antidetect: {
    id: 'antidetect',
    os: 'windows',
    browser: 'Chrome 143',
    userAgent: CHROME_WIN_UA,
    platform: 'Win32',
    languages: ['en-US', 'en'],
    timeZone: 'America/New_York',
    screen: [1920, 1080],
    availableScreen: [1920, 1040],
    devicePixelRatio: 1,
    hardwareConcurrency: 12,
    deviceMemory: 8,
    ip: {
      version: 4,
      connection: 'residential',
      asn: 64504,
      asOrg: 'Example Residential',
      country: 'US',
    },
    tls: { ...CHROME_TLS, prefix: 't13d1515h2', family: 'Chromium 120-130', postQuantum: false },
    http2: CHROME_H2,
    tcp: LINUX_TCP,
    dns: {
      operator: 'Cloudflare',
      asOrg: 'Example Anycast',
      country: 'US',
      ecs: false,
      dnssec: true,
    },
    webrtc: { exposesPublicIp: true, matchesHttpIp: false, local: 'mdns' },
    fonts: ['Arial', 'Apple SD Gothic Neo', 'Courier New', 'Helvetica Neue', 'Times New Roman'],
    gpu: {
      vendor: 'Google Inc. (Apple)',
      renderer: 'ANGLE (Apple, ANGLE Metal Renderer: Apple M1, Unspecified Version)',
      webgpu: null,
      software: false,
    },
    canvasNoise: 'per-call',
    audio: { sumAbs: 124.0434474889338, cpuClass: 'arm-neon', stable: false },
    systemColors: colors(),
    rules: [
      rule(
        'spoofing',
        'tcp-ttl-os-vs-ua',
        'high',
        ['net.tcp.syn', 'env.navigator'],
        { tcpOs: 'Linux', ttl: 64, uaOs: 'Windows' },
        'The TCP handshake looks like Linux (initial TTL 64), the User-Agent claims Windows.',
        ['antidetect-browser'],
      ),
      rule(
        'spoofing',
        'ua-chrome-without-pq',
        'medium',
        ['net.tls.clienthello', 'env.navigator'],
        { uaVersion: 143 },
        'The User-Agent claims Chrome 143, but the TLS handshake offers no post-quantum key share.',
      ),
      rule(
        'spoofing',
        'webgl-renderer-vs-ua',
        'high',
        ['render.webgl-params', 'env.navigator'],
        { renderer: 'Apple M1', uaOs: 'Windows' },
        'The WebGL renderer is an Apple GPU, but the User-Agent claims Windows.',
      ),
      rule(
        'spoofing',
        'fonts-vs-os',
        'medium',
        ['render.fonts', 'env.navigator'],
        { missing: 'Segoe UI', unexpected: 'Apple SD Gothic Neo', uaOs: 'Windows' },
        'Fonts do not fit Windows: Segoe UI is missing and Apple SD Gothic Neo is present.',
      ),
      rule(
        'spoofing',
        'webrtc-ip-vs-http-ip',
        'medium',
        ['media.ice', 'net.ip.intel'],
        {},
        'The WebRTC public address differs from the HTTP address: a proxy is in the path.',
        ['proxy'],
      ),
      rule(
        'spoofing',
        'render-noise',
        'low',
        ['render.canvas2d', 'audio.offline.compressor'],
        { scope: 'per-call', runs: 2 },
        'Canvas and audio readbacks differed between two identical runs: per-call noise.',
      ),
    ],
    matches: 0,
    revisit: 'same-visitor',
  },
};
