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
export const MIN_COUNT = 5;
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
];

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
): SignalOsStats {
  const collected = rows.map((row) => row[column] ?? MISSING).filter((v) => v !== MISSING);
  const counts = countValues(collected);
  const sorted = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const topValues = sorted
    .filter(([, count]) => count >= minCount)
    .slice(0, 12)
    .map(([label, count]) => ({ label, count }));
  return {
    os,
    sampleSize: collected.length,
    successRate: rows.length === 0 ? 0 : collected.length / rows.length,
    distinctValues: counts.size,
    shareUnique: shareUnique(counts.values()),
    simpson: simpsonIndex(counts.values()),
    entropyBits: entropyBits(counts.values()),
    smr: singleMeasurementRemoval(rows, column),
    topValues,
    otherCount: collected.length - topValues.reduce((sum, v) => sum + v.count, 0),
  };
}

interface RuleModel {
  readonly ruleId: string;
  readonly kind: AnomalyKind;
  readonly severity: Severity;
  readonly signals: readonly SignalId[];
  /** Share of a cohort that triggers the rule. */
  readonly rate: (os: OsFamily) => number;
  readonly example: (os: OsFamily, rng: Rng) => { params: Anomaly['params']; summary: string };
}

const OS_NAME: Readonly<Record<OsFamily, string>> = {
  windows: 'Windows',
  macos: 'macOS',
  linux: 'Linux',
  android: 'Android',
  ios: 'iOS',
  ipados: 'iPadOS',
  chromeos: 'ChromeOS',
  other: 'other',
};

const desktop = (os: OsFamily) => os === 'windows' || os === 'macos' || os === 'linux';

export const RULE_MODELS: readonly RuleModel[] = [
  {
    ruleId: 'automation-traces',
    kind: 'bot',
    severity: 'high',
    signals: ['ext.automation'],
    rate: (os) => (desktop(os) ? 0.004 : 0.0005),
    example: () => ({
      params: { trace: 'navigator.webdriver' },
      summary: 'navigator.webdriver is true.',
    }),
  },
  {
    ruleId: 'headless-user-agent',
    kind: 'bot',
    severity: 'high',
    signals: ['env.navigator'],
    rate: (os) => (os === 'linux' ? 0.02 : 0.001),
    example: () => ({
      params: { token: 'HeadlessChrome' },
      summary: 'The User-Agent contains HeadlessChrome.',
    }),
  },
  {
    ruleId: 'software-renderer',
    kind: 'bot',
    severity: 'medium',
    signals: ['render.webgl-params'],
    rate: (os) => (os === 'linux' ? 0.03 : 0.003),
    example: () => ({
      params: { renderer: 'SwiftShader' },
      summary: 'WebGL renders in software (SwiftShader), typical of servers and headless browsers.',
    }),
  },
  {
    ruleId: 'datacenter-ip',
    kind: 'bot',
    severity: 'low',
    signals: ['net.ip.intel'],
    rate: () => 0.02,
    example: () => ({
      params: { asOrg: 'Example Cloud' },
      summary: 'The address belongs to a cloud provider.',
    }),
  },
  {
    ruleId: 'tcp-ttl-os-vs-ua',
    kind: 'spoofing',
    severity: 'high',
    signals: ['net.tcp.syn', 'env.navigator'],
    rate: (os) => (os === 'windows' ? 0.006 : 0.002),
    example: (os) => ({
      params: { tcpOs: 'Linux', ttl: 64, uaOs: OS_NAME[os] },
      summary: `The TCP handshake looks like Linux (initial TTL 64), the User-Agent claims ${OS_NAME[os]}.`,
    }),
  },
  {
    ruleId: 'ua-chrome-without-pq',
    kind: 'spoofing',
    severity: 'medium',
    signals: ['net.tls.clienthello', 'env.navigator'],
    rate: () => 0.003,
    example: () => ({
      params: { uaVersion: 143 },
      summary:
        'The User-Agent claims Chrome 143, but the TLS handshake offers no post-quantum key share.',
    }),
  },
  {
    ruleId: 'webgl-renderer-vs-ua',
    kind: 'spoofing',
    severity: 'high',
    signals: ['render.webgl-params', 'env.navigator'],
    rate: () => 0.002,
    example: (os) => ({
      params: { renderer: 'Apple M1', uaOs: OS_NAME[os] },
      summary: `The WebGL renderer is an Apple GPU, but the User-Agent claims ${OS_NAME[os]}.`,
    }),
  },
  {
    ruleId: 'fonts-vs-os',
    kind: 'spoofing',
    severity: 'medium',
    signals: ['render.fonts', 'env.navigator'],
    rate: (os) => (desktop(os) ? 0.004 : 0.001),
    example: (os) => ({
      params: { missing: 'Segoe UI', unexpected: 'Apple SD Gothic Neo', uaOs: OS_NAME[os] },
      summary: `Fonts do not fit ${OS_NAME[os]}: Segoe UI is missing and Apple SD Gothic Neo is present.`,
    }),
  },
  {
    ruleId: 'webrtc-ip-vs-http-ip',
    kind: 'spoofing',
    severity: 'medium',
    signals: ['media.ice', 'net.ip.intel'],
    rate: () => 0.01,
    example: () => ({
      params: {},
      summary: 'The WebRTC public address differs from the HTTP address: a proxy is in the path.',
    }),
  },
  {
    ruleId: 'render-noise',
    kind: 'privacy',
    severity: 'info',
    signals: ['render.canvas2d', 'audio.offline.compressor'],
    rate: (os) => (os === 'macos' || os === 'ios' || os === 'ipados' ? 0.6 : 0.05),
    example: () => ({
      params: { scope: 'per-call', runs: 2 },
      summary: 'Canvas and audio readbacks differed between two identical runs: per-call noise.',
    }),
  },
  {
    ruleId: 'timezone-vs-geoip',
    kind: 'privacy',
    severity: 'low',
    signals: ['env.intl', 'net.ip.intel'],
    rate: () => 0.03,
    example: () => ({
      params: { timeZone: 'Asia/Seoul', ipCountry: 'NL' },
      summary: 'Browser time zone Asia/Seoul does not match the IP location NL.',
    }),
  },
  {
    ruleId: 'dns-country-vs-ip',
    kind: 'privacy',
    severity: 'low',
    signals: ['net.dns.resolver', 'net.ip.intel'],
    rate: () => 0.02,
    example: () => ({
      params: { resolverCountry: 'KR', ipCountry: 'NL' },
      summary: 'The DNS resolver is in KR while the connection comes from NL.',
    }),
  },
];

export interface SyntheticOptions {
  readonly seed?: number;
  readonly sizes?: Readonly<Partial<Record<OsFamily, number>>>;
  readonly now?: Date;
  readonly minCount?: number;
}

function sizesOf(options: SyntheticOptions): [OsFamily, number][] {
  return (Object.entries({ ...SAMPLE_SIZES, ...options.sizes }) as [OsFamily, number][]).filter(
    ([, size]) => size > 0,
  );
}

/** Report statistics computed from synthetic cohorts with the reference metrics. */
export function syntheticStats(options: SyntheticOptions = {}): ReportStats {
  const seed = options.seed ?? 1;
  const minCount = options.minCount ?? MIN_COUNT;
  const now = options.now ?? SAMPLE_EPOCH;
  const cohorts: CohortStats[] = [];
  const perSignal = SAMPLE_SIGNALS.map((): SignalOsStats[] => []);
  const perRule = RULE_MODELS.map((): RuleStats['byOs'][number][] => []);
  const ruleRng = createRng(seedFrom(`rules:${seed}`));
  for (const [os, size] of sizesOf(options)) {
    const rows = syntheticCohort(os, size, seed);
    const keys = countValues(rows.map((row) => row.join('\u0001')));
    cohorts.push({
      os,
      sampleSize: size,
      shareUnique: shareUnique(keys.values()),
      simpson: simpsonIndex(keys.values()),
      entropyBits: entropyBits(keys.values()),
    });
    for (let column = 0; column < SAMPLE_SIGNALS.length; column++) {
      perSignal[column]?.push(signalStats(os, rows, column, minCount));
    }
    RULE_MODELS.forEach((model, i) => {
      const hits = Math.round(size * model.rate(os) * (0.8 + 0.4 * ruleRng.next()));
      perRule[i]?.push({ os, hits, sampleSize: size });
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
    dataset: {
      label: 'Synthetic cohort (sample)',
      origin: 'synthetic',
      from: '2026-11-01',
      to: '2026-11-30',
    },
    fingerprint: { id: 'browserFP', algorithm: 'browser-fp-v1' },
    minCount,
    cohorts,
    signals,
    rules: RULE_MODELS.map(({ ruleId, kind, severity }, i) => ({
      ruleId,
      kind,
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
  const from = new Date(`${stats.dataset.from}T00:00:00.000Z`).getTime();
  const to = new Date(`${stats.dataset.to}T23:59:59.000Z`).getTime();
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
    const { params, summary } = choice.model.example(choice.os, rng);
    items.push({
      sessionId: `s_${rng.hex(12)}`,
      observedAt: new Date(from + rng.next() * (to - from)).toISOString(),
      os: choice.os,
      browser: pick(BROWSERS[choice.os], rng.int(0, 2)),
      kind: choice.model.kind,
      ruleId: choice.model.ruleId,
      severity: choice.model.severity,
      signals: choice.model.signals,
      params,
      summary,
    });
  }
  return items.sort((a, b) => b.observedAt.localeCompare(a.observedAt));
}
