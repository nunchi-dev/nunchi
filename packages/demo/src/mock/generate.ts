import {
  type CollectPayload,
  REGISTRY_VERSION,
  SIGNALS,
  type SignalId,
  type SignalResult,
} from '@nunchi/sdk';
import type {
  CountingWindow,
  Dataset,
  EvidenceSummary,
  IpAttribution,
  NetworkLayer,
  OsCohort,
  ReportLayer,
  RevisitResult,
  SignalAnonymity,
  StorageState,
  Uniqueness,
  Verdict,
  VerdictKind,
  VerdictOutcome,
  Verdicts,
  VisitorReport,
} from '../data/model.js';
import { ANALYSIS_LAYERS } from '../data/model.js';
import { sampleAdapters } from './adapters.js';
import { PERSONAS, type Persona, type PersonaId, type RuleHit } from './personas.js';
import { createRng, type Rng, seedFrom } from './rng.js';

// Sample-data generator. Used by the sample data source and by the tests; deterministic for a
// given persona, seed and time.

export const SAMPLE_EPOCH = new Date('2026-12-02T09:15:00.000Z');

export const NOTHING_STORED: StorageState = {
  stored: false,
  contributing: false,
  retainUntil: null,
  revisitTest: null,
  earlierContributions: null,
};

/** A visit's data is kept this long by default: enough to show the report and run a re-visit test. */
export const DEFAULT_RETENTION_MS = 60 * 60_000;

/** The storage state of a new visit: kept for at most an hour, then deleted. */
export function keptBriefly(visitedAt: Date): StorageState {
  return {
    stored: true,
    contributing: false,
    retainUntil: new Date(visitedAt.getTime() + DEFAULT_RETENTION_MS).toISOString(),
    revisitTest: null,
    earlierContributions: null,
  };
}

export const SAMPLE_DATASET: Dataset = {
  label: 'Synthetic cohort (repro simulator)',
  origin: 'synthetic',
};

export const SAMPLE_WINDOW: CountingWindow = { from: '2026-11-01', to: '2026-11-30', days: 30 };

/** Made-up cohort sizes and indices for the sample dataset. */
export const SAMPLE_COHORTS: readonly OsCohort[] = [
  { os: 'windows', sampleSize: 48210, simpson: 2.1e-5, shareUnique: 0.79 },
  { os: 'android', sampleSize: 21553, simpson: 6.8e-5, shareUnique: 0.58 },
  { os: 'ios', sampleSize: 15980, simpson: 9.1e-4, shareUnique: 0.34 },
  { os: 'macos', sampleSize: 9874, simpson: 1.4e-4, shareUnique: 0.71 },
  { os: 'linux', sampleSize: 3402, simpson: 3.3e-4, shareUnique: 0.83 },
  { os: 'ipados', sampleSize: 1204, simpson: 2.6e-3, shareUnique: 0.41 },
  { os: 'chromeos', sampleSize: 611, simpson: 5.9e-3, shareUnique: 0.52 },
];

export interface GenerateOptions {
  /** Session seed. Values that are per session (addresses, noisy hashes) derive from it. */
  readonly seed?: number;
  readonly now?: Date;
  /** Layers to include; the others stay null (still pending). Default: all. */
  readonly layers?: readonly ReportLayer[];
  readonly storage?: StorageState;
  /** The deployment runs the JA4+ methods (JA4T, JA4H; FoxIO License 1.1). Default: true. */
  readonly ja4plus?: boolean;
  /**
   * Credits of the IP data sources, as a server sends them. The sample data uses none: its values
   * come from no real source.
   */
  readonly ipAttribution?: readonly IpAttribution[];
}

const ALL_LAYERS: readonly ReportLayer[] = [
  'network',
  'browser',
  'verdicts',
  'uniqueness',
  'adapters',
];

/** Values that only depend on the client stack (JA4, JA3) are seeded by the stack, not the visit. */
function stackRng(...parts: readonly (string | number | boolean)[]): Rng {
  return createRng(seedFrom(parts.join('|')));
}

function sessionRng(persona: Persona, options: GenerateOptions, salt: string): Rng {
  return createRng(seedFrom(`${persona.id}|${options.seed ?? 0}|${salt}`));
}

function shuffle<T>(rng: Rng, items: readonly T[]): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = rng.int(0, i);
    [out[i], out[j]] = [out[j] as T, out[i] as T];
  }
  return out;
}

function ipv4(rng: Rng, block: '192.0.2' | '198.51.100' | '203.0.113'): string {
  return `${block}.${rng.int(1, 254)}`;
}

function ipv6(rng: Rng): string {
  return `2001:db8:${rng.hex(4)}:${rng.hex(4)}::${rng.hex(4)}`;
}

function httpAddress(persona: Persona, options: GenerateOptions): string {
  const rng = sessionRng(persona, options, 'ip');
  if (persona.ip.version === 6) return ipv6(rng);
  const hosted = persona.ip.connection === 'datacenter' || persona.ip.connection === 'vpn';
  return ipv4(rng, hosted ? '198.51.100' : '203.0.113');
}

function network(persona: Persona, options: GenerateOptions): NetworkLayer {
  const address = httpAddress(persona, options);
  const rng = sessionRng(persona, options, 'network');
  const cipherSuites = Number(persona.tls.prefix.slice(4, 6));
  const extensions = Number(persona.tls.prefix.slice(6, 8));
  const ja4Rng = stackRng('ja4', persona.tls.prefix, persona.tls.family, persona.tls.postQuantum);
  const webrtc = persona.webrtc;
  return {
    ip: {
      status: 'ok',
      signals: ['net.ip.intel'],
      value: {
        address,
        version: persona.ip.version,
        asn: persona.ip.asn,
        asOrg: persona.ip.asOrg,
        country: persona.ip.country,
        connection: persona.ip.connection,
        ...(options.ipAttribution?.length ? { attribution: options.ipAttribution } : {}),
      },
    },
    tls: {
      status: 'ok',
      signals: ['net.tls.clienthello'],
      value: {
        ja4: `${persona.tls.prefix}_${ja4Rng.hex(12)}_${ja4Rng.hex(12)}`,
        ja3: ja4Rng.hex(32),
        version: 'TLS 1.3',
        cipherSuites,
        extensions,
        alpn: persona.tls.alpn,
        postQuantum: persona.tls.postQuantum,
        family: persona.tls.family,
      },
    },
    http2: persona.http2
      ? { status: 'ok', signals: ['net.http2.frames'], value: { ...persona.http2 } }
      : {
          status: 'missing',
          reason: 'unavailable',
          signals: ['net.http2.frames'],
          detail: 'The connection did not use HTTP/2.',
        },
    tcp: persona.tcp
      ? {
          status: 'ok',
          signals: ['net.tcp.syn'],
          value: {
            ja4t:
              options.ja4plus === false
                ? null
                : `${persona.tcp.windowSize}_${persona.tcp.options}_${persona.tcp.mss}_${persona.tcp.scale}`,
            ttl: persona.tcp.initialTtl - persona.tcp.hops,
            initialTtl: persona.tcp.initialTtl,
            mss: persona.tcp.mss,
            windowSize: persona.tcp.windowSize,
            osGuess: persona.tcp.osGuess,
            p0f: persona.tcp.p0f,
          },
        }
      : { status: 'missing', reason: 'unavailable', signals: ['net.tcp.syn'] },
    dns: {
      status: 'ok',
      signals: ['net.dns.resolver'],
      value: {
        resolver: ipv4(rng, '192.0.2'),
        asOrg: persona.dns.asOrg,
        country: persona.dns.country,
        operator: persona.dns.operator,
        ecsSubnet: persona.dns.ecs ? '203.0.113.0/24' : null,
        dnssecValidating: persona.dns.dnssec,
      },
    },
    webrtc:
      webrtc === 'blocked'
        ? {
            status: 'missing',
            reason: 'blocked',
            signals: ['media.ice'],
            detail: 'The browser gathered no ICE candidates.',
          }
        : {
            status: 'ok',
            signals: ['media.ice'],
            value: {
              publicIp: webrtc.exposesPublicIp
                ? webrtc.matchesHttpIp
                  ? address
                  : ipv4(rng, '198.51.100')
                : null,
              matchesHttpIp: webrtc.exposesPublicIp ? webrtc.matchesHttpIp : null,
              localCandidates: webrtc.local,
            },
          },
  };
}

function browser(persona: Persona, options: GenerateOptions): VisitorReport['browser'] {
  const noisy = sessionRng(persona, options, 'noise');
  const stable = stackRng('render', persona.id);
  const canvasRng = persona.canvasNoise === 'none' ? stable : noisy;
  const audio = persona.audio;
  return {
    environment: {
      status: 'ok',
      signals: ['env.navigator', 'env.intl', 'env.screen', 'env.hardware'],
      value: {
        userAgent: persona.userAgent,
        browser: persona.browser,
        os: persona.os,
        languages: persona.languages,
        timeZone: persona.timeZone,
        screen: persona.screen,
        availableScreen: persona.availableScreen,
        devicePixelRatio: persona.devicePixelRatio,
        hardwareConcurrency: persona.hardwareConcurrency,
        deviceMemory: persona.deviceMemory,
      },
    },
    fonts: {
      status: 'ok',
      signals: ['render.fonts'],
      value: { detected: persona.fonts, tested: 52 },
    },
    gpu: { status: 'ok', signals: ['render.webgl-params', 'render.webgpu'], value: persona.gpu },
    canvas: {
      status: 'ok',
      signals: ['render.canvas2d'],
      value: { hash: canvasRng.hex(64), variants: 7, noise: persona.canvasNoise },
    },
    audio:
      audio === 'blocked'
        ? { status: 'missing', reason: 'blocked', signals: ['audio.offline.compressor'] }
        : {
            status: 'ok',
            signals: ['audio.offline.compressor'],
            value: {
              sumAbs: audio.sumAbs,
              pcmSha256: (audio.stable ? stable : noisy).hex(64),
              cpuClass: audio.cpuClass,
              stableAcrossRuns: audio.stable,
            },
          },
    systemColors: {
      status: 'ok',
      signals: ['css.system-colors'],
      value: { colors: persona.systemColors, tested: 42 },
    },
  };
}

const SEVERITY_RANK = { info: 0, low: 1, medium: 2, high: 3 } as const;

/**
 * verdicts-v1 (W5): bot and spoofing are `detected` on a high hit or two medium hits and
 * `suspected` on one medium or two low hits; privacy is `detected` on any hit. Every rule of the
 * sample is evaluated, so `unknown` never occurs here.
 */
export function outcomeOf(kind: VerdictKind, hits: readonly RuleHit[]): VerdictOutcome {
  if (kind === 'privacy') return hits.length > 0 ? 'detected' : 'not-detected';
  const count = (severity: RuleHit['severity']) =>
    hits.filter((h) => h.severity === severity).length;
  if (count('high') > 0 || count('medium') >= 2) return 'detected';
  if (count('medium') === 1 || count('low') >= 2) return 'suspected';
  return 'not-detected';
}

/** Hits whose parameters depend on the session, such as the addresses WebRTC revealed. */
function withSessionParams(hit: RuleHit, net: NetworkLayer): RuleHit {
  if (hit.finding !== 'srflx-differs') return hit;
  const http = net.ip.status === 'ok' ? net.ip.value.address : null;
  const srflx = net.webrtc.status === 'ok' ? net.webrtc.value.publicIp : null;
  return { ...hit, params: { httpIp: http, srflx: srflx ? [srflx] : [] } };
}

function verdict(kind: VerdictKind, persona: Persona, net: NetworkLayer): Verdict {
  const hits = persona.rules
    .filter((hit) => hit.kind === kind)
    .map((hit) => withSessionParams(hit, net))
    .sort(
      (a, b) =>
        SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] || a.ruleId.localeCompare(b.ruleId),
    );
  return {
    outcome: outcomeOf(kind, hits),
    confidence: null,
    labels: [...new Set(hits.flatMap((hit) => hit.labels))],
    evidence: hits.map(({ ruleId, finding, severity, signals, params, summary }) => ({
      ruleId,
      finding,
      severity,
      signals,
      params,
      summary,
    })),
  };
}

function verdicts(persona: Persona, net: NetworkLayer): Verdicts {
  return {
    bot: verdict('bot', persona, net),
    spoofing: verdict('spoofing', persona, net),
    privacy: verdict('privacy', persona, net),
  };
}

const RARITY_CANDIDATES: readonly SignalId[] = [
  'render.fonts',
  'render.webgl-params',
  'render.canvas2d',
  'env.intl',
  'css.system-colors',
  'env.screen',
  'env.navigator',
  'audio.offline.compressor',
  'env.hardware',
];

/** (N + 1) / (k + 1), exact; N and k exclude the visitor's own browser. */
export function oneInFor(sampleSize: number, matches: number): number {
  return (sampleSize + 1) / (matches + 1);
}

function uniqueness(persona: Persona): Uniqueness {
  const cohort = SAMPLE_COHORTS.find((c) => c.os === persona.os) ?? SAMPLE_COHORTS[0];
  if (!cohort) throw new Error('sample cohorts are empty');
  const oneIn = oneInFor(cohort.sampleSize, persona.matches);
  const rng = stackRng('rarity', persona.id);
  const order = shuffle(rng, RARITY_CANDIDATES);
  const fractions = [0.6, 0.31, 0.12, 0.05, 0.02];
  const rarestSignals: SignalAnonymity[] = fractions.map((fraction, i) => {
    const target = oneIn * fraction * (0.85 + rng.next() * 0.3);
    // k_s: browsers sharing this one value, at least those sharing the whole fingerprint.
    const k = Math.min(
      cohort.sampleSize,
      Math.max(persona.matches, Math.round((cohort.sampleSize + 1) / target) - 1),
    );
    return { signal: order[i] as SignalId, oneIn: oneInFor(cohort.sampleSize, k) };
  });
  rarestSignals.sort((a, b) => b.oneIn - a.oneIn || a.signal.localeCompare(b.signal));
  return {
    fingerprint: 'browserFP',
    algorithm: 'browser-fp-v1',
    os: cohort.os,
    unit: 'browser-instance',
    window: SAMPLE_WINDOW,
    sampleSize: cohort.sampleSize,
    matches: persona.matches,
    oneIn,
    dataset: SAMPLE_DATASET,
    cohorts: SAMPLE_COHORTS,
    rarestSignals,
  };
}

function evidenceSummary(persona: Persona, options: GenerateOptions): EvidenceSummary {
  return { merkleRoot: sessionRng(persona, options, 'merkle').hex(64), files: 9 };
}

export function generateReport(personaId: PersonaId, options: GenerateOptions = {}): VisitorReport {
  const persona = PERSONAS[personaId];
  const now = options.now ?? SAMPLE_EPOCH;
  const layers = new Set(options.layers ?? ALL_LAYERS);
  const net = network(persona, options);
  const storage = options.storage ?? keptBriefly(now);
  return {
    reportVersion: 1,
    sessionId: `s_${sessionRng(persona, options, 'sid').hex(16)}`,
    generatedAt: now.toISOString(),
    registryVersion: REGISTRY_VERSION,
    consentLevel: 'T1',
    source: 'sample',
    algorithms: {
      ...(layers.has('verdicts') ? { verdicts: 'verdicts-v1' } : {}),
      ...(layers.has('uniqueness')
        ? { uniqueness: 'visitor-uniqueness-v1', units: 'units-browser-instance-v1' }
        : {}),
    },
    analysis: [...ANALYSIS_LAYERS].every((layer) => layers.has(layer)) ? 'current' : 'none',
    network: layers.has('network') ? net : null,
    browser: layers.has('browser') ? browser(persona, options) : null,
    verdicts: layers.has('verdicts') ? verdicts(persona, net) : null,
    uniqueness: layers.has('uniqueness') ? uniqueness(persona) : null,
    adapters: layers.has('adapters')
      ? sampleAdapters({
          persona,
          net,
          now,
          ja4plus: options.ja4plus ?? true,
          client: (salt) =>
            persona.canvasNoise === 'per-call'
              ? sessionRng(persona, options, salt)
              : stackRng('adapter', salt, persona.id),
          firstPartyId: storage.contributing
            ? `fp_${stackRng('first-party', persona.id).hex(16)}`
            : null,
        })
      : null,
    storage,
    evidence: evidenceSummary(persona, options),
  };
}

/** Layers that match for each outcome of `revisit-layers-v1`; a VPN changes only networkFP. */
const REVISIT_LAYERS = {
  'same-visitor': { browserFP: 'same', deviceFP: 'same' },
  'probable-link': { browserFP: 'different', deviceFP: 'same' },
  'new-visitor': { browserFP: 'different', deviceFP: 'different' },
} as const;

export function generateRevisitResult(
  personaId: PersonaId,
  testId: string,
  elapsedSeconds: number,
): RevisitResult {
  const persona = PERSONAS[personaId];
  const vpn = persona.ip.connection === 'vpn';
  const noisy = persona.canvasNoise !== 'none';
  const differing: SignalId[] = ['storage.persistence-audit'];
  if (noisy) differing.push('render.canvas2d', 'audio.offline.compressor');
  if (vpn) differing.push('net.ip.intel');
  const candidates: SignalId[] = [
    'render.webgl-params',
    'render.fonts',
    'env.screen',
    'net.tls.clienthello',
    'env.intl',
    'net.ip.intel',
  ];
  const matched = candidates.filter((id) => !differing.includes(id));
  return {
    testId,
    algorithm: 'revisit-layers-v1',
    outcome: persona.revisit,
    layers: { ...REVISIT_LAYERS[persona.revisit], networkFP: vpn ? 'different' : 'same' },
    // The mock compares layers, which has no score, thresholds or held reasons.
    score: null,
    thresholds: null,
    held: null,
    elapsedSeconds,
    changed: {
      ip: vpn,
      ipPrefix: vpn,
      storageCleared: true,
      // No collector estimates private mode yet.
      privateMode: null,
      userAgent: false,
    },
    matchedSignals: matched.slice(0, 5),
    differingSignals: differing,
  };
}

function uuid(rng: Rng): string {
  const hex = rng.hex(32);
  const variant = '89ab'.charAt(rng.int(0, 3));
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** The schema's signal result; `blobRefs` is not yet part of the SDK's SignalResult type. */
type PayloadSignal = SignalResult & { readonly blobRefs?: readonly string[] };

function signal(
  id: SignalId,
  raw: unknown,
  ms: number,
  extra: Partial<PayloadSignal> = {},
): PayloadSignal {
  return {
    id,
    v: SIGNALS[id].version,
    ctx: 'window',
    ok: true,
    err: null,
    ms,
    raw,
    runs: 1,
    ...extra,
  };
}

/**
 * A collect payload (schemas/collect-payload.schema.json) consistent with the persona's report,
 * for the raw-evidence view and for contract tests. Raw shapes follow registry 0.2.0 where it
 * defines them (env.screen, render.canvas2d, audio.offline.compressor).
 */
export function generateCollectPayload(
  personaId: PersonaId,
  options: GenerateOptions = {},
): CollectPayload {
  const persona = PERSONAS[personaId];
  const now = options.now ?? SAMPLE_EPOCH;
  const rng = sessionRng(persona, options, 'payload');
  const report = generateReport(personaId, { ...options, layers: ['browser'] });
  const b = report.browser;
  const canvas = b?.canvas.status === 'ok' ? b.canvas.value : null;
  const variant = (hash: string) => ({
    name: 'fpjs-text',
    width: 240,
    height: 60,
    pngSha256: hash,
    rgbaSha256: rng.hex(64),
    winding: true,
  });
  const canvasRaw = canvas && {
    variants: [variant(canvas.hash)],
    knownAnswerDeviation: persona.canvasNoise === 'none' ? 0 : rng.int(3, 40),
    crossSiteDiffers: persona.canvasNoise === 'per-site' ? true : null,
  };
  const noisyCanvas = persona.canvasNoise === 'per-call';
  // A second readback that differs from the first is evidence of per-call noise.
  const secondRun = noisyCanvas && canvasRaw ? variant(rng.hex(64)) : null;
  const audio = persona.audio === 'blocked' ? null : persona.audio;
  const pcmSha256 = b?.audio.status === 'ok' ? b.audio.value.pcmSha256 : rng.hex(64);
  const automated = persona.rules.some((hit) => hit.ruleId === 'automation-traces');
  // Blobs are content-addressed: `ref` equals `sha256` (contract PR #10).
  const blob = (sha256: string, mediaType: string, bytes: number) => ({
    ref: sha256,
    mediaType,
    sha256,
    bytes,
    encoding: 'upload' as const,
  });
  const canvasBlobs = canvasRaw
    ? [canvasRaw.variants[0]?.pngSha256 ?? rng.hex(64), ...(secondRun ? [secondRun.pngSha256] : [])]
    : [];
  const signals: PayloadSignal[] = [
    signal(
      'env.navigator',
      {
        userAgent: persona.userAgent,
        platform: persona.platform,
        languages: persona.languages,
        plugins: persona.os === 'windows' || persona.os === 'macos' ? ['PDF Viewer'] : [],
        webdriver: automated,
      },
      0.8,
    ),
    signal(
      'env.screen',
      {
        width: persona.screen[0],
        height: persona.screen[1],
        availWidth: persona.availableScreen[0],
        availHeight: persona.availableScreen[1],
        availLeft: 0,
        availTop: 0,
        colorDepth: 24,
        pixelDepth: 24,
        orientationType:
          persona.screen[0] >= persona.screen[1] ? 'landscape-primary' : 'portrait-primary',
        orientationAngle: 0,
        isExtended: persona.os === 'windows' || persona.os === 'macos' ? false : null,
        devicePixelRatio: persona.devicePixelRatio,
        innerWidth: Math.min(persona.availableScreen[0], 1280),
        innerHeight: Math.min(persona.availableScreen[1] - 120, 900),
        outerWidth: Math.min(persona.availableScreen[0], 1296),
        outerHeight: Math.min(persona.availableScreen[1], 1000),
        screenX: 0,
        screenY: 0,
        visualViewportScale: 1,
        scrollbarWidth: persona.os === 'windows' ? 17 : 0,
        refreshRateHz: 60,
      },
      1.2,
    ),
    signal(
      'env.intl',
      { timeZone: persona.timeZone, locale: persona.languages[0] ?? 'en-US' },
      0.4,
    ),
    signal(
      'render.webgl-params',
      { unmaskedVendor: persona.gpu.vendor, unmaskedRenderer: persona.gpu.renderer },
      6.5,
    ),
    signal('render.fonts', { detected: persona.fonts, tested: 52 }, 38.2),
    signal(
      'css.system-colors',
      Object.fromEntries(persona.systemColors.map((c) => [c.keyword, c.value])),
      2.1,
    ),
  ];
  if (canvasRaw) {
    signals.push(
      signal('render.canvas2d', canvasRaw, 24.7, {
        runs: 2,
        stableAcrossRuns: !noisyCanvas,
        ...(secondRun ? { rawRuns: [canvasRaw, { ...canvasRaw, variants: [secondRun] }] } : {}),
        blobRefs: canvasBlobs,
      }),
    );
  }
  if (audio) {
    signals.push(
      signal(
        'audio.offline.compressor',
        { sumAbs: audio.sumAbs, sampleRate: 44100, length: 5000, compressorReduction: null },
        21.3,
        { runs: 2, stableAcrossRuns: audio.stable, blobRefs: [pcmSha256] },
      ),
    );
  }
  if (automated) {
    signals.push(signal('ext.automation', { indicators: { cdcProps: false } }, 0.3));
  }
  return {
    payloadVersion: 1,
    sid: report.sessionId,
    nonce: `n_${rng.hex(16)}`,
    payloadId: uuid(rng),
    attempt: 1,
    mode: 'full',
    envDigest: rng.hex(64),
    sdk: { version: '0.0.0', buildHash: 'sample' },
    registryVersion: REGISTRY_VERSION,
    consentLevel: 'T1',
    startedAt: now.toISOString(),
    finishedAt: new Date(now.getTime() + 412).toISOString(),
    page: { origin: 'https://demo.example', path: '/' },
    signals,
    skipped: [
      { id: 'hw.geolocation', reason: 'consent' },
      { id: 'audio.mic-track', reason: 'consent' },
    ],
    blobs: [
      ...canvasBlobs.map((sha256) => blob(sha256, 'image/png', 9214)),
      ...(audio ? [blob(pcmSha256, 'application/vnd.nunchi.pcm-f32le', 20000)] : []),
    ],
  };
}
