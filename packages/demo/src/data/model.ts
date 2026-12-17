import type { SignalId, Tier } from '@nunchi/sdk';

// The visitor report: the read model the demo renders. It is derived on the server from the
// session's evidence bundle (network capture, SDK payload, analysis and adapters). The shared
// contract is schemas/visitor-report.schema.json (docs/specs/visitor-report.md).

/** Operating-system families, as in `os.family` of schemas/env-spec.schema.json. */
export const OS_FAMILIES = [
  'windows',
  'macos',
  'linux',
  'android',
  'ios',
  'ipados',
  'chromeos',
] as const;
export type OsFamily = (typeof OS_FAMILIES)[number] | 'other';

/** Why a value is absent. Absence is never silent (docs/specs/collect-payload.md, `skipped`). */
export type MissingReason =
  /** The browser lacks the API. */
  | 'unsupported'
  /** A browser setting, privacy tool or extension blocked the measurement. */
  | 'blocked'
  /** The signal's tier is above the consented tier. */
  | 'consent'
  /** This deployment cannot observe it, for example TCP SYN capture behind a load balancer. */
  | 'unavailable'
  /** The collector or the analysis failed. */
  | 'error';

/** One displayed fact and the registry signals it was derived from. */
export type Observed<T> =
  | { readonly status: 'ok'; readonly value: T; readonly signals: readonly SignalId[] }
  | {
      readonly status: 'missing';
      readonly reason: MissingReason;
      readonly signals: readonly SignalId[];
      /** Short English explanation from the producer, shown when the UI has no better text. */
      readonly detail?: string;
    };

export type ConnectionType =
  | 'residential'
  | 'mobile'
  | 'business'
  | 'datacenter'
  | 'vpn'
  | 'tor'
  | 'unknown';

/** A credit an IP data source requires, for example DB-IP Lite under CC BY 4.0. */
export interface IpAttribution {
  /** As the source asks for it, for example `IP Geolocation by DB-IP`. */
  readonly text: string;
  readonly url?: string;
  /** SPDX identifier of the data licence, for example `CC-BY-4.0`. */
  readonly license?: string;
}

export interface IpInfo {
  /** Address as seen by the server; deployments may truncate it (IP shortening option). */
  readonly address: string;
  readonly version: 4 | 6;
  readonly asn: number | null;
  readonly asOrg: string | null;
  /** ISO 3166-1 alpha-2. */
  readonly country: string | null;
  readonly connection: ConnectionType;
  /** Credits of the IP data sources the operator configured; shown next to the network layer. */
  readonly attribution?: readonly IpAttribution[];
}

export interface TlsInfo {
  readonly ja4: string;
  /** MD5 hex; null when the producer does not compute JA3. */
  readonly ja3: string | null;
  /** Highest version offered, for example `TLS 1.3`. */
  readonly version: string;
  /** Offered cipher suites and extensions, GREASE excluded. */
  readonly cipherSuites: number;
  readonly extensions: number;
  readonly alpn: readonly string[];
  /** A post-quantum hybrid key share (for example X25519MLKEM768) was offered. */
  readonly postQuantum: boolean;
  /** Closest known client stack, for example `Chromium 140+`; null when unknown. */
  readonly family: string | null;
}

export interface Http2Info {
  /** Akamai HTTP/2 fingerprint: SETTINGS|WINDOW_UPDATE|PRIORITY|pseudo-header order. */
  readonly akamai: string;
  readonly family: string | null;
}

export interface TcpInfo {
  /** null when the deployment does not run JA4+ (FoxIO License 1.1). */
  readonly ja4t: string | null;
  /** TTL as received and the inferred initial TTL (64, 128 or 255). */
  readonly ttl: number;
  readonly initialTtl: number;
  readonly mss: number;
  readonly windowSize: number;
  /** Operating system suggested by the SYN packet alone. */
  readonly osGuess: OsFamily | 'unknown';
  /** p0f signature label, when one matched. */
  readonly p0f: string | null;
}

export interface DnsInfo {
  /** Address of the resolver that queried our authoritative server. */
  readonly resolver: string;
  readonly asOrg: string | null;
  readonly country: string | null;
  /** Known public resolver operator; null for ISP and unknown resolvers. */
  readonly operator: string | null;
  /** EDNS Client Subnet sent by the resolver, revealing part of your address. */
  readonly ecsSubnet: string | null;
  readonly dnssecValidating: boolean | null;
}

export interface WebRtcInfo {
  /** Server-reflexive (public) address from our STUN server; null when none was gathered. */
  readonly publicIp: string | null;
  readonly matchesHttpIp: boolean | null;
  /** What host candidates reveal about the local network. */
  readonly localCandidates: 'mdns' | 'private-ip' | 'none';
}

export interface NetworkLayer {
  readonly ip: Observed<IpInfo>;
  readonly tls: Observed<TlsInfo>;
  readonly http2: Observed<Http2Info>;
  readonly tcp: Observed<TcpInfo>;
  readonly dns: Observed<DnsInfo>;
  readonly webrtc: Observed<WebRtcInfo>;
}

export interface EnvironmentInfo {
  readonly userAgent: string;
  /** Browser and OS as parsed from the User-Agent and UA Client Hints. */
  readonly browser: string;
  readonly os: OsFamily;
  readonly languages: readonly string[];
  readonly timeZone: string;
  /** Screen and available screen size in CSS pixels. */
  readonly screen: readonly [number, number];
  readonly availableScreen: readonly [number, number];
  readonly devicePixelRatio: number;
  readonly hardwareConcurrency: number | null;
  readonly deviceMemory: number | null;
}

export interface FontsInfo {
  readonly detected: readonly string[];
  /** Number of candidate families probed. */
  readonly tested: number;
}

export interface GpuInfo {
  /** WebGL unmasked vendor and renderer strings. */
  readonly vendor: string | null;
  readonly renderer: string | null;
  readonly webgpu: { readonly vendor: string; readonly architecture: string } | null;
  /** Software rasterizer (SwiftShader, llvmpipe) instead of a GPU. */
  readonly software: boolean;
}

export type NoiseVerdict = 'none' | 'per-call' | 'per-site' | 'unknown';

export interface CanvasInfo {
  /** SHA-256 of the reference variant's PNG bytes (hex). */
  readonly hash: string;
  readonly variants: number;
  readonly noise: NoiseVerdict;
}

export type AudioCpuClass = 'x86-nofma' | 'x64-fma' | 'arm-neon' | 'unknown';

export interface AudioInfo {
  readonly sumAbs: number;
  readonly pcmSha256: string;
  readonly cpuClass: AudioCpuClass;
  readonly stableAcrossRuns: boolean | null;
}

export interface SystemColor {
  /** CSS system color keyword, for example `AccentColor`. */
  readonly keyword: string;
  /** Computed value as reported, for example `rgb(0, 120, 212)`. */
  readonly value: string;
}

export interface SystemColorsInfo {
  readonly colors: readonly SystemColor[];
  /** Keywords evaluated (42 in registry 0.2.0). */
  readonly tested: number;
}

export interface BrowserLayer {
  readonly environment: Observed<EnvironmentInfo>;
  readonly fonts: Observed<FontsInfo>;
  readonly gpu: Observed<GpuInfo>;
  readonly canvas: Observed<CanvasInfo>;
  readonly audio: Observed<AudioInfo>;
  readonly systemColors: Observed<SystemColorsInfo>;
}

export const VERDICT_KINDS = ['bot', 'spoofing', 'privacy'] as const;
export type VerdictKind = (typeof VERDICT_KINDS)[number];
export type VerdictOutcome = 'detected' | 'suspected' | 'not-detected' | 'unknown';
export type Severity = 'info' | 'low' | 'medium' | 'high';

/** A rule parameter: `*Country` values are ISO 3166-1 alpha-2, `*Os` values an OS family. */
export type ParamValue = string | number | boolean | null | readonly string[] | readonly number[];

/** One consistency rule or indicator that fired (plan §5.7). */
export interface Evidence {
  /** One of the frozen rule ids, for example `tcp-ttl-os-vs-ua`. */
  readonly ruleId: string;
  /** The specific contradiction, unique across rules; the UI localizes by it. */
  readonly finding: string;
  readonly severity: Severity;
  readonly signals: readonly SignalId[];
  /** Values the rule compared; used to fill localized explanations. */
  readonly params: Readonly<Record<string, ParamValue>>;
  /** English explanation from the rule engine; the fallback when a finding is not localized. */
  readonly summary: string;
}

export interface Verdict {
  /**
   * Bot and spoofing: `detected` on a high hit or two medium hits, `suspected` on one medium or two
   * low hits. Privacy: `detected` on any hit. `unknown` when every rule of the verdict was skipped.
   */
  readonly outcome: VerdictOutcome;
  /** null until calibrated confidence exists (verdicts-v2). */
  readonly confidence: number | null;
  /** Tools or techniques named by the evidence, for example `brave-farbling` or `vpn`. */
  readonly labels: readonly string[];
  readonly evidence: readonly Evidence[];
}

export type Verdicts = { readonly [K in VerdictKind]: Verdict };

/** Uniqueness of one operating-system cohort in the reference dataset. */
export interface OsCohort {
  readonly os: OsFamily;
  /** Browsers counted, one per browser instance per 30 days (docs/specs/dedup.md). */
  readonly sampleSize: number;
  /** Unbiased Simpson index Σnᵢ(nᵢ−1)/N(N−1): chance that two random browsers match. */
  readonly simpson: number;
  /** Share of browsers whose fingerprint is unique in the cohort. */
  readonly shareUnique: number;
}

export interface SignalAnonymity {
  readonly signal: SignalId;
  /** Roughly one browser in `oneIn` of the cohort shares your value of this signal. */
  readonly oneIn: number;
}

export interface Dataset {
  readonly label: string;
  /** synthetic: simulator output; lab: operator devices; opt-in: visitors who contributed. */
  readonly origin: 'synthetic' | 'lab' | 'opt-in';
}

/** Counting window, both dates inclusive. */
export interface CountingWindow {
  readonly from: string;
  readonly to: string;
  readonly days: number;
}

export interface Uniqueness {
  /** Identifier layer compared (plan §5.4). */
  readonly fingerprint: 'browserFP' | 'deviceFP' | 'networkFP';
  /** Algorithm id of that layer, for example `browser-fp-v1`. */
  readonly algorithm: string;
  /** Your cohort and its size N, your own browser excluded. */
  readonly os: OsFamily;
  /** One browser instance per window is counted once (docs/specs/dedup.md, layer 5). */
  readonly unit: 'browser-instance';
  readonly window: CountingWindow;
  readonly sampleSize: number;
  /** Browsers in the cohort with exactly your fingerprint (k, you excluded). */
  readonly matches: number;
  /** (N + 1) / (k + 1), exact: you are one in this many. The UI rounds for display. */
  readonly oneIn: number;
  readonly dataset: Dataset;
  /** Every cohort, so that the card can be read against other operating systems. */
  readonly cohorts: readonly OsCohort[];
  /** Per-signal "one in N" (same formula, k counted per signal), rarest first. */
  readonly rarestSignals: readonly SignalAnonymity[];
}

/**
 * Fidelity grades of the service fingerprint adapters (plan §5.8): A reproduces a public
 * algorithm exactly; B hashes a vendor's measurement set as published by research; C models a
 * vendor's observed matching behaviour. B and C are never the vendor's real identifier.
 */
export type Fidelity = 'A' | 'B' | 'C';

/** client: a browser library; network: computed by the capture server; model: grades B and C. */
export type AdapterLayer = 'client' | 'network' | 'model';

export interface AdapterTarget {
  /** Library, method or modelled service, for example `FingerprintJS (open source)`. */
  readonly service: string;
  /** Reproduced library version or the research the model follows; network: the algorithm id. */
  readonly version: string;
  /** SPDX licence of the reproduced code; null when there is none to name. */
  readonly license: string | null;
  /** Package (`npm:<name>@<version>`), repository, publication or URL. */
  readonly source: string;
}

/** An input the adapter needed and did not get. */
export interface AdapterGap {
  readonly signal: SignalId;
  readonly reason: MissingReason;
  /** The adapter's own reason, for example `not-collected` or `skipped:unsupported`. */
  readonly detail: string;
  /** Raw field that was absent. */
  readonly field?: string;
  /** Component or measurement that needed the input. */
  readonly component?: string;
}

/** A JSON value. JavaScript values JSON cannot carry are tagged objects such as `{"$js": "undefined"}`. */
export type JsonValue =
  | null
  | boolean
  | number
  | string
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

/**
 * Stands in for a component value whose canonical JSON exceeds 256 bytes. A type alias, not an
 * interface, so that it is itself a JsonValue.
 */
export type ComponentDigest = {
  /** First 16 bytes of SHA-256(adapter id, 0x00, canonical JSON), lowercase hex. */
  readonly $digest: string;
  readonly bytes: number;
};

export function isComponentDigest(value: JsonValue | undefined): value is ComponentDigest {
  return typeof value === 'object' && value !== null && '$digest' in value;
}

export interface AdapterResult {
  /** Algorithm id `<name>-v<N>`, frozen once on main; display texts key on `<name>`. */
  readonly id: string;
  readonly target: AdapterTarget;
  readonly fidelity: Fidelity;
  readonly layer: AdapterLayer;
  /** null when an input is missing (see `missing`). */
  readonly value: string | null;
  readonly missing: readonly AdapterGap[];
  /** Named inputs of the value: small ones inline, larger ones as a ComponentDigest. */
  readonly components: Readonly<Record<string, JsonValue>>;
  /** Producer notes in English; B and C carry their disclaimer and source. */
  readonly notes: readonly string[];
}

export interface RevisitTest {
  readonly testId: string;
  readonly createdAt: string;
  /** The server forgets the saved fingerprint at this time. */
  readonly expiresAt: string;
}

export type RevisitOutcome = 'same-visitor' | 'probable-link' | 'new-visitor';

/** Whether an identifier layer is equal in both visits; unknown when it cannot be compared. */
export type LayerMatch = 'same' | 'different' | 'unknown';

export const REVISIT_LAYERS = ['browserFP', 'deviceFP', 'networkFP'] as const;
export type RevisitLayer = (typeof REVISIT_LAYERS)[number];

export interface RevisitResult {
  readonly testId: string;
  /** Comparison algorithm: `match-v0`, else `revisit-layers-v1`. */
  readonly algorithm: string;
  /**
   * match-v0: link, probable or new. revisit-layers-v1: browserFP same: same visitor; else
   * deviceFP same: probable link; else new visitor.
   */
  readonly outcome: RevisitOutcome;
  readonly layers: { readonly [K in RevisitLayer]: LayerMatch };
  /** Matching score and thresholds τ_low, τ_high (plan §5.5); null for the layer comparison. */
  readonly score: number | null;
  readonly thresholds: { readonly low: number; readonly high: number } | null;
  /** Why match-v0 did not link (`hardware-noise:canvas`, `score`, …); null for the layer comparison. */
  readonly held: readonly string[] | null;
  readonly elapsedSeconds: number;
  /** What differs between the two visits. */
  readonly changed: {
    readonly ip: boolean;
    readonly ipPrefix: boolean;
    readonly storageCleared: boolean;
    readonly privateMode: boolean | null;
    readonly userAgent: boolean;
  };
  /** Signals that matched and carried the score, strongest first. */
  readonly matchedSignals: readonly SignalId[];
  readonly differingSignals: readonly SignalId[];
}

/**
 * Sessions the visitor contributed on earlier visits and that are still in the research dataset.
 * The session cookie no longer names them; the visitor cookie set by opting in does.
 */
export interface EarlierContributions {
  /** Contributed sessions, the current one not counted. */
  readonly sessions: number;
  /** When the last of them is deleted. */
  readonly retainUntil: string;
}

export interface StorageState {
  /** Anything about this session, or an earlier contribution of this visitor, is kept. */
  readonly stored: boolean;
  /** This session is in the research dataset. */
  readonly contributing: boolean;
  /** When this session's data is deleted. */
  readonly retainUntil: string | null;
  readonly revisitTest: RevisitTest | null;
  /** null when the visitor cookie reaches no earlier contribution. */
  readonly earlierContributions: EarlierContributions | null;
}

export interface EvidenceSummary {
  readonly merkleRoot: string;
  readonly files: number;
}

export interface VisitorReport {
  readonly reportVersion: 1;
  /** Public session id (`s_…`), never the secret token of the session cookie. */
  readonly sessionId: string;
  readonly generatedAt: string;
  readonly registryVersion: string;
  readonly consentLevel: Tier;
  /** sample: generated demo data, not the visitor's browser. */
  readonly source: 'live' | 'sample';
  /** Versions of the algorithms behind the layers, keyed by output (`verdicts`, `uniqueness`). */
  readonly algorithms: Readonly<Record<string, string>>;
  /**
   * Which analysis `verdicts`, `uniqueness` and `adapters` come from: none yet, one of earlier
   * evidence of this visit (a newer one is due), or one of all the evidence there is.
   */
  readonly analysis: 'none' | 'previous' | 'current';
  /** Layers are null while still being collected or analysed; `uniqueness` also without a sample. */
  readonly network: NetworkLayer | null;
  readonly browser: BrowserLayer | null;
  readonly verdicts: Verdicts | null;
  readonly uniqueness: Uniqueness | null;
  readonly adapters: readonly AdapterResult[] | null;
  readonly storage: StorageState;
  readonly evidence: EvidenceSummary | null;
}

export const REPORT_LAYERS = ['network', 'browser', 'verdicts', 'uniqueness', 'adapters'] as const;
export type ReportLayer = (typeof REPORT_LAYERS)[number];

/** The layers that the analysis produces, after the server has the visit's evidence. */
export const ANALYSIS_LAYERS: ReadonlySet<ReportLayer> = new Set([
  'verdicts',
  'uniqueness',
  'adapters',
]);

/**
 * The layers that are still to come: those of the analysis until the report has the current one.
 * With it, `uniqueness` stays null when there is too little to compare (visitor report, "Lifecycle
 * and format"): it is not to come then.
 */
export function pendingLayers(report: VisitorReport): ReportLayer[] {
  return REPORT_LAYERS.filter((layer) => {
    if (report.analysis === 'previous' && ANALYSIS_LAYERS.has(layer)) return true;
    return report[layer] === null && !(layer === 'uniqueness' && report.analysis === 'current');
  });
}

/** The layers that come from an analysis before the newest evidence of the visit. */
export function outdatedLayers(report: VisitorReport): ReportLayer[] {
  if (report.analysis !== 'previous') return [];
  return REPORT_LAYERS.filter((layer) => ANALYSIS_LAYERS.has(layer) && report[layer] !== null);
}

/** The analysis ran, and found too little to compare the visitor's fingerprint with. */
export function tooFewToCompare(report: VisitorReport): boolean {
  return report.analysis === 'current' && report.uniqueness === null;
}

/** The report as if it had not been analysed. */
export function withoutAnalysis(report: VisitorReport): VisitorReport {
  return { ...report, analysis: 'none', verdicts: null, uniqueness: null, adapters: null };
}

export function isComplete(report: VisitorReport): boolean {
  return pendingLayers(report).length === 0;
}

/**
 * The report `next`, with every field that has not changed since `previous` taken over from
 * `previous`: a layer that is the same in both keeps its objects, so the page leaves its section
 * alone. `changed` tells whether anything differs apart from `generatedAt`, which the server
 * stamps anew on every request.
 */
export function keepUnchanged(
  previous: VisitorReport | null,
  next: VisitorReport,
): { readonly report: VisitorReport; readonly changed: boolean } {
  if (!previous) return { report: next, changed: true };
  const before = previous as unknown as Readonly<Record<string, unknown>>;
  let changed = Object.keys(before).some((key) => !Object.hasOwn(next, key));
  const merged: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(next)) {
    const old = before[key];
    const same = Object.hasOwn(before, key) && JSON.stringify(old) === JSON.stringify(value);
    merged[key] = same ? old : value;
    if (!same && key !== 'generatedAt') changed = true;
  }
  return { report: merged as unknown as VisitorReport, changed };
}
