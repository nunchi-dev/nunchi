import { REGISTRY_VERSION, type SignalId } from '@nunchi/sdk';
import type {
  Anomaly,
  AnomalyKind,
  CohortStats,
  OsFamily,
  ReportStats,
  RuleStats,
  Severity,
  SignalOsStats,
  SignalStats,
} from '../data/model.js';
import {
  countValues,
  entropyBits,
  shareUnique,
  simpsonIndex,
  singleMeasurementRemoval,
} from './metrics.js';
import { createRng, hashHex, type Rng, seedFrom, zipf } from './rng.js';

// Synthetic cohort for the sample dashboard and the tests. Browsers are drawn from latent
// variables (browser version, device, installed-software profile, theme, locale) so that signals
// are correlated the way real ones are: JA4 and the User-Agent carry the same browser version, the
// GPU and the canvas share the device. Noisy canvases (Safari AFP) are normalized to one value, as
// the fingerprint layer does, instead of making every browser unique. All values are made up;
// addresses never appear.

export const SAMPLE_SIZES: Readonly<Record<OsFamily, number>> = {
  windows: 6000,
  android: 3200,
  ios: 2400,
  macos: 1600,
  linux: 800,
  ipados: 300,
  chromeos: 200,
  other: 60,
};

export const SAMPLE_EPOCH = new Date('2026-12-02T09:00:00.000Z');
/** Default k-anonymity threshold (W5): smaller groups and per-OS rows are not shown. */
export const MIN_COUNT = 10;
const MISSING = '∅';

/** The signals the sample tracks, in the order of their columns. */
export const SAMPLE_SIGNALS: readonly SignalId[] = [
  'render.fonts',
  'render.webgl-params',
  'render.canvas2d',
  'env.intl',
  'css.system-colors',
  'env.screen',
  'net.http.headers',
  'env.navigator',
  'audio.speech-voices',
  'env.hardware',
  'render.mathml',
  'env.storage',
  'audio.offline.compressor',
  'net.tls.clienthello',
  'net.http2.frames',
  'env.network-info',
];

/** Signals that are measured but not part of the fingerprint (volatile): SMR does not apply. */
export const OUTSIDE_FINGERPRINT: readonly SignalId[] = ['env.network-info'];

const FAILURE_RATE: Partial<Record<SignalId, number>> = {
  'render.canvas2d': 0.005,
  'render.webgl-params': 0.008,
  'audio.offline.compressor': 0.01,
  'audio.speech-voices': 0.03,
  'render.fonts': 0.002,
};

const BROWSERS: Readonly<Record<OsFamily, readonly string[]>> = {
  windows: [
    'Chrome 143',
    'Edge 143',
    'Chrome 142',
    'Firefox 146',
    'Edge 142',
    'Opera 120',
    'Brave 1.97',
    'Whale 4.34',
    'Firefox 145',
  ],
  macos: ['Safari 26', 'Chrome 143', 'Safari 18', 'Firefox 146', 'Edge 143'],
  linux: ['Firefox 146', 'Chrome 143', 'Chromium 143', 'Firefox 140 ESR', 'Brave 1.97'],
  android: ['Chrome 143', 'Samsung Internet 29', 'Chrome 142', 'Firefox 146', 'Whale 4.3'],
  ios: ['Safari 26', 'Safari 18', 'Chrome 143 (WebKit)', 'Whale 4.3 (WebKit)'],
  ipados: ['Safari 26', 'Safari 18', 'Chrome 143 (WebKit)'],
  chromeos: ['Chrome 143', 'Chrome 142'],
  other: ['Chrome 143', 'Firefox 146'],
};

const DEVICES: Readonly<Record<OsFamily, number>> = {
  windows: 400,
  macos: 60,
  linux: 200,
  android: 500,
  ios: 30,
  ipados: 20,
  chromeos: 60,
  other: 40,
};

const PROFILES: Readonly<Record<OsFamily, number>> = {
  windows: 1500,
  macos: 400,
  linux: 900,
  android: 300,
  ios: 12,
  ipados: 10,
  chromeos: 30,
  other: 60,
};

const GPUS: Readonly<Record<OsFamily, readonly string[]>> = {
  windows: [
    'ANGLE (Intel UHD Graphics 620)',
    'ANGLE (NVIDIA GeForce RTX 3060)',
    'ANGLE (AMD Radeon RX 6600)',
    'ANGLE (Intel Iris Xe Graphics)',
    'ANGLE (NVIDIA GeForce GTX 1650)',
  ],
  macos: ['Apple M1', 'Apple M2', 'Apple M3', 'Intel Iris Plus Graphics'],
  linux: [
    'Mesa Intel UHD Graphics',
    'AMD Radeon (radeonsi)',
    'NVIDIA GeForce GTX 1060',
    'llvmpipe (LLVM 17)',
  ],
  android: ['Adreno (TM) 740', 'Adreno (TM) 650', 'Mali-G78', 'Mali-G57', 'Xclipse 920'],
  ios: ['Apple GPU'],
  ipados: ['Apple GPU'],
  chromeos: ['ANGLE (Intel UHD Graphics 600)', 'ANGLE (Mali-G72)'],
  other: ['ANGLE (Unknown)'],
};

const RESOLUTIONS: Readonly<Record<OsFamily, readonly string[]>> = {
  windows: ['1920×1032', '1536×816', '1366×728', '2560×1392', '1920×1040', '1280×680', '1600×860'],
  macos: ['1512×944', '1440×875', '1728×1079', '1920×1055', '2560×1415'],
  linux: ['1920×1080', '1920×1053', '2560×1440', '1366×768'],
  android: ['412×915', '360×800', '384×854', '412×892', '393×873'],
  ios: ['393×852', '390×844', '430×932', '375×812'],
  ipados: ['820×1180', '1024×1366', '834×1194'],
  chromeos: ['1366×768', '1536×864'],
  other: ['1920×1080'],
};

const LOCALES = [
  'en-US',
  'ko-KR',
  'de-DE',
  'ja-JP',
  'fr-FR',
  'es-ES',
  'pt-BR',
  'zh-CN',
  'en-GB',
  'it-IT',
  'nl-NL',
  'pl-PL',
  'tr-TR',
  'sv-SE',
];
const TIME_ZONES: Readonly<Record<string, readonly string[]>> = {
  'en-US': [
    'America/New_York',
    'America/Chicago',
    'America/Los_Angeles',
    'America/Denver',
    'America/Phoenix',
  ],
  'ko-KR': ['Asia/Seoul'],
  'de-DE': ['Europe/Berlin', 'Europe/Vienna', 'Europe/Zurich'],
  'ja-JP': ['Asia/Tokyo'],
  'fr-FR': ['Europe/Paris', 'Europe/Brussels'],
  'es-ES': ['Europe/Madrid', 'America/Mexico_City', 'America/Bogota'],
  'pt-BR': ['America/Sao_Paulo', 'America/Recife'],
  'zh-CN': ['Asia/Shanghai'],
  'en-GB': ['Europe/London', 'Europe/Dublin'],
  'it-IT': ['Europe/Rome'],
  'nl-NL': ['Europe/Amsterdam'],
  'pl-PL': ['Europe/Warsaw'],
  'tr-TR': ['Europe/Istanbul'],
  'sv-SE': ['Europe/Stockholm'],
};

const H2 = {
  chromium: '1:65536;2:0;4:6291456;6:262144|15663105|0|m,a,s,p',
  firefox: '1:65536;2:0;4:131072;5:16384|12517377|0|m,p,a,s',
  webkit: '2:0;3:100;4:2097152;9:1|10420225|0|m,s,a,p',
} as const;
const JA4_PREFIX = { chromium: 't13d1516h2', firefox: 't13d1717h2', webkit: 't13d2014h2' } as const;
const AUDIO_SUMS = {
  'x64-fma': '124.04347527516074',
  'x86-nofma': '124.04347657808103',
  'arm-neon': '124.04344968475198',
} as const;

type Family = keyof typeof H2;

function family(browser: string): Family {
  if (/Safari|WebKit/.test(browser)) return 'webkit';
  if (/Firefox/.test(browser)) return 'firefox';
  return 'chromium';
}

function cpuClass(os: OsFamily, device: number): keyof typeof AUDIO_SUMS {
  const u = seedFrom(`cpu:${os}:${device}`) / 2 ** 32;
  if (os === 'android' || os === 'ios' || os === 'ipados') return 'arm-neon';
  if (os === 'macos') return u < 0.85 ? 'arm-neon' : 'x64-fma';
  return u < 0.78 ? 'x64-fma' : u < 0.96 ? 'x86-nofma' : 'arm-neon';
}

const pick = <T>(items: readonly T[], index: number): T => items[index % items.length] as T;

/** One synthetic browser: a value (or the missing marker) per sample signal. */
function browserRow(os: OsFamily, rng: Rng, draws: ReturnType<typeof samplers>): string[] {
  const browser = pick(BROWSERS[os], draws.browser(rng));
  const fam = family(browser);
  const device = draws.device(rng);
  const profile = draws.profile(rng);
  const theme = draws.theme(rng);
  const localeIndex = draws.locale(rng);
  const locale = pick(LOCALES, localeIndex);
  const cpu = cpuClass(os, device);
  // GPU model and driver revision: correlated with the device but not identical to it.
  const gpus = GPUS[os];
  const revision = Math.floor(device / gpus.length) % 24;
  const gpu = `${pick(gpus, device)}${revision > 0 ? ` · rev ${revision}` : ''}`;
  const zones = TIME_ZONES[locale] ?? ['UTC'];
  const values: Partial<Record<SignalId, string>> = {
    'render.fonts': `font set ${hashHex(`${os}:fonts:${profile}`, 6)}`,
    'render.webgl-params': gpu,
    // WebKit adds per-call noise (Safari AFP); the fingerprint layer keeps the verdict, not the
    // random readback.
    'render.canvas2d':
      fam === 'webkit'
        ? 'per-call noise'
        : `canvas ${hashHex(`${device % 40}:${fam}:${profile % 9}`, 8)}`,
    'env.intl': pick(zones, rng.chance(0.8) ? 0 : rng.int(0, zones.length - 1)),
    'css.system-colors': `accent ${hashHex(`${os}:accent:${theme}`, 6)}`,
    'env.screen': pick(RESOLUTIONS[os], device),
    'net.http.headers': rng.chance(0.4)
      ? `${locale},${locale.slice(0, 2)};q=0.9,en-US;q=0.8,en;q=0.7`
      : `${locale},${locale.slice(0, 2)};q=0.9`,
    'env.navigator': `${browser} / ${os}`,
    'audio.speech-voices': `${12 + localeIndex * 2 + (profile % 3)} voices`,
    'env.hardware': `${pick([4, 8, 8, 12, 16, 6, 20, 24, 2, 32], device)} threads`,
    'render.mathml': `${fam} mathml ${hashHex(`${fam}:${profile % 5}`, 4)}`,
    'env.storage': rng.chance(0.9) ? '10 GiB' : `${pick([2, 4, 20, 60], rng.int(0, 3))} GiB`,
    'audio.offline.compressor': `${AUDIO_SUMS[cpu]} (${cpu})`,
    'net.tls.clienthello': `${JA4_PREFIX[fam]}_${hashHex(`${fam}:${browser.split(' ')[1] ?? ''}`, 12)}`,
    'net.http2.frames': H2[fam],
    'env.network-info': `${pick(['4g', '4g', '4g', '3g', 'wifi'], rng.int(0, 4))} · ${pick([10, 10, 5, 1.5], rng.int(0, 3))} Mbps`,
  };
  return SAMPLE_SIGNALS.map((id) =>
    rng.chance(FAILURE_RATE[id] ?? 0.0005) ? MISSING : (values[id] ?? MISSING),
  );
}

function samplers(os: OsFamily) {
  return {
    browser: zipf(BROWSERS[os].length, 1.6),
    device: zipf(DEVICES[os], 1.25),
    profile: zipf(PROFILES[os], 1.3),
    theme: zipf(24, 1.8),
    locale: zipf(LOCALES.length, 1.7),
  };
}

/** A synthetic cohort: one row per browser, one column per entry of SAMPLE_SIGNALS. */
export function syntheticCohort(os: OsFamily, size: number, seed: number): string[][] {
  const rng = createRng(seedFrom(`${os}:${seed}`));
  const draws = samplers(os);
  return Array.from({ length: size }, () => browserRow(os, rng, draws));
}

function signalStats(
  os: OsFamily,
  rows: readonly string[][],
  column: number,
  minCount: number,
  fingerprintColumns: readonly number[],
): SignalOsStats {
  const collected = rows.map((row) => row[column] ?? MISSING).filter((v) => v !== MISSING);
  const counts = countValues(collected);
  const sorted = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const topValues = sorted
    .filter(([, count]) => count >= minCount)
    .slice(0, 12)
    .map(([label, count]) => ({ label, count }));
  const position = fingerprintColumns.indexOf(column);
  return {
    os,
    sampleSize: collected.length,
    successRate: rows.length === 0 ? 0 : collected.length / rows.length,
    distinctValues: counts.size,
    shareUnique: shareUnique(counts.values()),
    simpson: simpsonIndex(counts.values()),
    entropyBits: entropyBits(counts.values()),
    smr:
      position < 0
        ? null
        : singleMeasurementRemoval(
            rows.map((row) => fingerprintColumns.map((c) => row[c] ?? MISSING)),
            position,
          ),
    topValues,
    otherCount: collected.length - topValues.reduce((sum, v) => sum + v.count, 0),
  };
}

interface Finding {
  readonly finding: string;
  readonly kind: AnomalyKind;
  readonly params: (os: OsFamily) => Anomaly['params'];
  readonly summary: string;
}

/** A rule with W5's frozen id and severity, how often it is evaluated and hit, and its findings. */
interface RuleModel {
  readonly ruleId: string;
  readonly severity: Severity;
  readonly signals: readonly SignalId[];
  /** Share of a cohort where the rule is evaluated (not skipped). */
  readonly evaluated: (os: OsFamily) => number;
  /** Share of evaluated units that hit. */
  readonly rate: (os: OsFamily) => number;
  readonly findings: (os: OsFamily) => readonly Finding[];
}

const desktop = (os: OsFamily) => os === 'windows' || os === 'macos' || os === 'linux';
const webkitOnly = (os: OsFamily) => os === 'ios' || os === 'ipados';
const always = () => 1;

/** Sample hits of the frozen rules and indicators (W5's ids, findings and severities). */
export const RULE_MODELS: readonly RuleModel[] = [
  {
    ruleId: 'automation-traces',
    severity: 'high',
    signals: ['env.navigator', 'ext.automation'],
    evaluated: always,
    rate: (os) => (os === 'linux' ? 0.02 : desktop(os) ? 0.004 : 0.0005),
    findings: (os) => [
      {
        finding: 'automation-detected',
        kind: 'bot',
        params: () =>
          os === 'linux'
            ? { indicators: ['webdriver', 'headless-user-agent'], token: 'HeadlessChrome' }
            : { indicators: ['webdriver'] },
        summary: 'navigator.webdriver, automation bindings or tampered getters.',
      },
    ],
  },
  {
    ruleId: 'webgl-renderer-vs-ua',
    severity: 'high',
    signals: ['render.webgl-params', 'env.navigator'],
    evaluated: () => 0.99,
    rate: (os) => (os === 'linux' ? 0.02 : 0.003),
    findings: (os) => [
      os === 'linux'
        ? {
            finding: 'software-renderer',
            kind: 'bot',
            params: () => ({
              backend: 'vulkan',
              gpuVendor: 'software',
              renderer: 'SwiftShader Device (Subzero)',
              uaOs: 'linux',
            }),
            summary: 'WebGL renders in software while the user agent is not headless.',
          }
        : {
            finding: 'apple-gpu-off-apple',
            kind: 'spoofing',
            params: (o) => ({
              backend: 'metal',
              gpuVendor: 'apple',
              renderer: 'ANGLE (Apple, ANGLE Metal Renderer: Apple M1)',
              uaOs: o,
            }),
            summary: 'WebGL renderer does not fit the operating system in the user agent.',
          },
    ],
  },
  {
    ruleId: 'datacenter-ip',
    severity: 'medium',
    signals: ['net.ip.intel'],
    evaluated: always,
    rate: () => 0.02,
    findings: () => [
      {
        finding: 'hosting-asn',
        kind: 'bot',
        params: () => ({ hosting: true, asnType: 'hosting', asOrg: 'Example Cloud' }),
        summary: 'The address belongs to a hosting network.',
      },
    ],
  },
  {
    ruleId: 'tcp-ttl-os-vs-ua',
    severity: 'medium',
    signals: ['env.navigator', 'net.tcp.syn'],
    evaluated: () => 0.97,
    rate: (os) => (os === 'windows' ? 0.012 : 0.004),
    findings: () => [
      {
        finding: 'tcp-ttl-mismatch',
        kind: 'spoofing',
        params: (os) =>
          os === 'windows'
            ? { initialTtl: 64, tcpOs: 'unix', ttl: 52, uaOs: os }
            : { initialTtl: 128, tcpOs: 'windows', ttl: 113, uaOs: os },
        summary: 'OS implied by the TCP initial TTL differs from the user agent.',
      },
    ],
  },
  {
    ruleId: 'cpu-arch-vs-uach',
    severity: 'high',
    signals: ['env.uach', 'audio.offline.compressor'],
    // UA Client Hints exist in Chromium only: skipped for WebKit cohorts.
    evaluated: (os) => (webkitOnly(os) ? 0 : os === 'macos' ? 0.35 : 0.8),
    rate: () => 0.002,
    findings: () => [
      {
        finding: 'cpu-arch-mismatch',
        kind: 'spoofing',
        params: () => ({ claimed: 'x86', measured: 'arm' }),
        summary: 'CPU architecture measured by audio or Math differs from UA-CH architecture.',
      },
    ],
  },
  {
    ruleId: 'fonts-vs-os',
    severity: 'medium',
    signals: ['render.fonts', 'env.navigator'],
    evaluated: (os) => (desktop(os) ? 0.98 : 0),
    rate: () => 0.004,
    findings: () => [
      {
        finding: 'foreign-fonts',
        kind: 'spoofing',
        params: (os) => ({ missing: ['Segoe UI'], uaOs: os, unexpected: ['Apple SD Gothic Neo'] }),
        summary: 'Installed fonts do not fit the operating system in the user agent.',
      },
    ],
  },
  {
    ruleId: 'accept-language-vs-languages',
    severity: 'medium',
    signals: ['net.http.headers', 'env.navigator'],
    evaluated: always,
    rate: () => 0.006,
    findings: () => [
      {
        finding: 'language-mismatch',
        kind: 'spoofing',
        params: () => ({ httpPrimary: 'en', jsPrimary: 'ru' }),
        summary: 'Accept-Language and navigator.languages disagree on the primary language.',
      },
    ],
  },
  {
    ruleId: 'ua-chrome-without-pq',
    severity: 'low',
    signals: ['net.tls.clienthello', 'env.navigator'],
    evaluated: (os) => (webkitOnly(os) ? 0 : 0.85),
    rate: () => 0.003,
    findings: () => [
      {
        finding: 'pq-key-share-missing',
        kind: 'spoofing',
        params: () => ({ uaVersion: 143 }),
        summary: 'Chrome 131+ user agent without a post-quantum key share.',
      },
    ],
  },
  {
    ruleId: 'webrtc-ip-vs-http-ip',
    severity: 'medium',
    signals: ['media.ice', 'net.ip.intel'],
    evaluated: () => 0.9,
    rate: () => 0.01,
    findings: () => [
      {
        finding: 'srflx-differs',
        kind: 'privacy',
        // Operator views get networks, not addresses (docs/specs/demo-api.md).
        params: () => ({ httpIp: '198.51.100.0/24', srflx: ['203.0.113.0/24'] }),
        summary: 'The WebRTC server-reflexive address differs from the HTTP address.',
      },
    ],
  },
  {
    ruleId: 'render-noise',
    severity: 'info',
    signals: ['render.canvas2d', 'audio.offline.compressor'],
    evaluated: always,
    rate: (os) => (os === 'macos' || webkitOnly(os) ? 0.6 : 0.05),
    findings: () => [
      {
        finding: 'noise-detected',
        kind: 'privacy',
        params: () => ({
          indicators: ['canvas-runs-differ', 'audio-runs-differ'],
          runs: 2,
          scope: 'per-call',
        }),
        summary: 'Canvas or audio output carries injected noise.',
      },
    ],
  },
  {
    ruleId: 'small-mss-datacenter',
    severity: 'medium',
    signals: ['net.tcp.syn', 'net.ip.intel'],
    evaluated: () => 0.97,
    rate: () => 0.015,
    findings: () => [
      {
        finding: 'tunnel-from-hosting',
        kind: 'privacy',
        params: () => ({ hosting: true, asnType: 'hosting', asOrg: 'Example Hosting', mss: 1380 }),
        summary: 'Reduced TCP MSS from a hosting network.',
      },
    ],
  },
  {
    ruleId: 'timezone-vs-geoip',
    severity: 'low',
    signals: ['env.intl', 'net.ip.intel'],
    evaluated: () => 0.95,
    rate: () => 0.03,
    findings: () => [
      {
        finding: 'timezone-mismatch',
        kind: 'privacy',
        params: () => ({ ipCountry: 'NL', timeZone: 'Asia/Seoul', timeZoneCountries: ['KR'] }),
        summary: "Browser time zone is not used in the IP's country.",
      },
    ],
  },
  {
    ruleId: 'dns-country-vs-ip',
    severity: 'low',
    signals: ['net.dns.resolver', 'net.ip.intel'],
    evaluated: () => 0.9,
    rate: () => 0.02,
    findings: () => [
      {
        finding: 'dns-country-mismatch',
        kind: 'privacy',
        params: () => ({ ipCountry: 'NL', resolverCountry: 'KR' }),
        summary: 'The DNS resolver is in another country than the IP address.',
      },
    ],
  },
  {
    ruleId: 'anonymizer-ip',
    severity: 'info',
    signals: ['net.ip.intel'],
    evaluated: always,
    rate: () => 0.025,
    findings: () => [
      {
        finding: 'vpn-list',
        kind: 'privacy',
        params: () => ({ lists: ['vpn'], asOrg: 'Example Hosting' }),
        summary: 'The address is on a list of VPN servers.',
      },
    ],
  },
];

export interface SyntheticOptions {
  readonly seed?: number;
  readonly sizes?: Readonly<Partial<Record<OsFamily, number>>>;
  readonly now?: Date;
  readonly minCount?: number;
}

const WINDOW = { from: '2026-11-01', to: '2026-11-30', days: 30 } as const;

function sizesOf(options: SyntheticOptions): [OsFamily, number][] {
  return (Object.entries({ ...SAMPLE_SIZES, ...options.sizes }) as [OsFamily, number][]).filter(
    ([, size]) => size > 0,
  );
}

/**
 * Report statistics computed from synthetic cohorts with the reference metrics. Per-OS rows below
 * the k-anonymity threshold are left out, as W5 does.
 */
export function syntheticStats(options: SyntheticOptions = {}): ReportStats {
  const seed = options.seed ?? 1;
  const minCount = options.minCount ?? MIN_COUNT;
  const now = options.now ?? SAMPLE_EPOCH;
  const fingerprintColumns = SAMPLE_SIGNALS.flatMap((id, column) =>
    OUTSIDE_FINGERPRINT.includes(id) ? [] : [column],
  );
  const cohorts: CohortStats[] = [];
  const perSignal = SAMPLE_SIGNALS.map((): SignalOsStats[] => []);
  const perRule = RULE_MODELS.map((): RuleStats['byOs'][number][] => []);
  const ruleRng = createRng(seedFrom(`rules:${seed}`));
  for (const [os, size] of sizesOf(options)) {
    if (size < minCount) continue;
    const rows = syntheticCohort(os, size, seed);
    const keys = countValues(
      rows.map((row) => fingerprintColumns.map((c) => row[c]).join('\u0001')),
    );
    cohorts.push({
      os,
      sampleSize: size,
      shareUnique: shareUnique(keys.values()),
      simpson: simpsonIndex(keys.values()),
      entropyBits: entropyBits(keys.values()),
    });
    for (let column = 0; column < SAMPLE_SIGNALS.length; column++) {
      const stats = signalStats(os, rows, column, minCount, fingerprintColumns);
      if (stats.sampleSize >= minCount) perSignal[column]?.push(stats);
    }
    RULE_MODELS.forEach((model, i) => {
      const evaluated = Math.round(size * model.evaluated(os));
      const hits = Math.round(evaluated * model.rate(os) * (0.8 + 0.4 * ruleRng.next()));
      if (evaluated >= minCount) perRule[i]?.push({ os, hits, evaluated, sampleSize: size });
    });
  }
  const signals: SignalStats[] = SAMPLE_SIGNALS.map((signal, i) => ({
    signal,
    byOs: perSignal[i] ?? [],
  }));
  return {
    statsVersion: 1,
    generatedAt: now.toISOString(),
    registryVersion: REGISTRY_VERSION,
    source: 'sample',
    dataset: { label: 'Synthetic cohort (sample)', origin: 'synthetic' },
    unit: 'browser-instance',
    window: WINDOW,
    algorithms: {
      units: 'units-browser-instance-v1',
      uniqueness: 'uniqueness-v2',
      smr: 'smr-v1',
      fingerprint: 'browser-fp-v1',
    },
    fingerprint: { id: 'browserFP', algorithm: 'browser-fp-v1' },
    minCount,
    cohorts,
    signals,
    rules: RULE_MODELS.map(({ ruleId, severity }, i) => ({
      ruleId,
      severity,
      byOs: perRule[i] ?? [],
    })),
  };
}

/** Recent anomalies for the sample dashboard, newest first. */
export function syntheticAnomalies(stats: ReportStats, count = 120, seed = 1): Anomaly[] {
  const rng = createRng(seedFrom(`anomalies:${seed}`));
  const weighted = stats.rules.flatMap((rule) => {
    const model = RULE_MODELS.find((m) => m.ruleId === rule.ruleId);
    return model ? rule.byOs.map((entry) => ({ model, os: entry.os, weight: entry.hits })) : [];
  });
  const totalWeight = weighted.reduce((sum, w) => sum + w.weight, 0);
  const from = new Date(`${stats.window.from}T00:00:00.000Z`).getTime();
  const to = new Date(`${stats.window.to}T23:59:59.000Z`).getTime();
  const items: Anomaly[] = [];
  for (let i = 0; i < count && totalWeight > 0; i++) {
    let target = rng.next() * totalWeight;
    let choice = weighted[weighted.length - 1];
    for (const candidate of weighted) {
      target -= candidate.weight;
      if (target < 0) {
        choice = candidate;
        break;
      }
    }
    if (!choice) break;
    const findings = choice.model.findings(choice.os);
    const found = findings[rng.int(0, findings.length - 1)];
    if (!found) continue;
    items.push({
      sessionId: `s_${rng.hex(12)}`,
      observedAt: new Date(from + rng.next() * (to - from)).toISOString(),
      os: choice.os,
      browser: pick(BROWSERS[choice.os], rng.int(0, 2)),
      kind: found.kind,
      ruleId: choice.model.ruleId,
      finding: found.finding,
      severity: choice.model.severity,
      signals: choice.model.signals,
      params: found.params(choice.os),
      summary: found.summary,
    });
  }
  return items.sort((a, b) => b.observedAt.localeCompare(a.observedAt));
}
