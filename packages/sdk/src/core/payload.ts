import type { SignalId, Tier } from '../generated/signals.js';
import type { SignalResult, SkippedCollector } from './types.js';

// Wire types mirroring schemas/*.schema.json. The JSON Schemas are normative; see
// docs/specs/collect-payload.md and docs/specs/dedup.md.

export interface Build {
  readonly version: string;
  readonly buildHash: string;
}

/** Canonical low-cost environment summary hashed into `envDigest`. */
export interface EnvSummary {
  readonly userAgent: string;
  /** UA-CH brands as `brand/majorVersion`, in the reported order. */
  readonly uaBrands?: readonly string[];
  readonly platform: string;
  readonly languages: readonly string[];
  readonly timeZone: string;
  /** `[width, height, colorDepth]` in CSS pixels and bits. */
  readonly screen: readonly [number, number, number];
  readonly devicePixelRatio: number;
  readonly hardwareConcurrency: number;
}

/** Sent before collecting so that the server can skip signals it already holds. */
export interface PlanRequest {
  readonly planRequestVersion: 1;
  readonly sid: string;
  readonly nonce: string;
  readonly sdk: Build;
  readonly registryVersion: string;
  readonly consentLevel?: Tier;
  readonly envDigest: string;
  readonly env: EnvSummary;
  readonly lastPlanId?: string;
}

export type PlanMode = 'full' | 'delta' | 'heartbeat' | 'none';
export type PlanReason = 'new-browser' | 'env-changed' | 'stale' | 'fresh' | 'rate-limited';

/** An ICE server passed unchanged to `RTCPeerConnection`: a STUN or TURN probe of this page. */
export interface IceServer {
  readonly urls: readonly string[];
  readonly username?: string;
  readonly credential?: string;
}

/**
 * Probe parameters the server derives from the plan request's page nonce (docs/specs/dedup.md,
 * "Probe parameters"). The SDK never builds probe names or credentials itself.
 */
export interface ProbeParameters {
  readonly iceServers?: readonly IceServer[];
  /**
   * Loaded once, exactly as given: its query carries the fetch channel tag, without which the probe
   * server answers 404. Resource Timing then shows its DNS lookup.
   */
  readonly resolverProbeUrl?: string;
  /**
   * Path of the CSS probe stylesheet relative to the URL of the plan request; resolve it with
   * `resolveCssProbeStylesheet`. Inserted only when the page does not render the CSS probes on
   * the server.
   */
  readonly cssProbeStylesheetUrl?: string;
}

/** A plain relative path: no scheme, no leading slash, no dot segments, no query or fragment. */
const PROBE_PATH = /^[A-Za-z0-9][A-Za-z0-9_.~-]*(\/[A-Za-z0-9][A-Za-z0-9_.~-]*)*$/;

/**
 * Absolute URL of the CSS probe stylesheet: `probes.cssProbeStylesheetUrl` resolved against the
 * URL the plan was requested from, so it stays under the collection API's base whatever host or
 * path prefix the API is served under. `null` for anything but a plain relative path (the
 * schema's `pattern`): a plan can never make the page load a stylesheet from somewhere else.
 */
export function resolveCssProbeStylesheet(path: string, planUrl: string): string | null {
  if (path.length > 512 || !PROBE_PATH.test(path)) return null;
  try {
    return new URL(path, planUrl).href;
  } catch {
    return null; // planUrl is not an absolute URL
  }
}

/** The server's answer: which signals to collect now, if any. */
export interface CollectionPlan {
  readonly planVersion: 1;
  readonly planId: string;
  readonly mode: PlanMode;
  readonly reason: PlanReason;
  /** Signals to collect; empty for `heartbeat` and `none`. */
  readonly collect: readonly SignalId[];
  readonly issuedAt: string;
  readonly expiresAt: string;
  /** How long one tab may hold the cross-tab collection lock. */
  readonly lockTtlMs?: number;
  /** Parameters of the probes that the page fires; absent when there are none. */
  readonly probes?: ProbeParameters;
}

export type PayloadMode = 'full' | 'delta' | 'heartbeat';

export interface PayloadBlob {
  readonly ref: string;
  readonly mediaType: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly encoding: 'base64' | 'upload';
  readonly data?: string;
}

/** What the SDK posts to the ingest endpoint. */
export interface CollectPayload {
  readonly payloadVersion: 1;
  readonly sid: string;
  readonly nonce: string;
  /** Idempotency key: identical for every retry or duplicate send of the same payload. */
  readonly payloadId: string;
  readonly attempt?: number;
  readonly mode: PayloadMode;
  readonly planId?: string;
  readonly envDigest: string;
  readonly sdk: Build;
  readonly registryVersion: string;
  readonly consentLevel?: Tier;
  readonly grantedPermissions?: readonly string[];
  readonly startedAt: string;
  readonly finishedAt?: string;
  readonly page?: { readonly origin?: string; readonly path?: string };
  readonly signals: readonly SignalResult[];
  readonly skipped?: readonly SkippedCollector[];
  readonly blobs?: readonly PayloadBlob[];
  /** What became of the plan's probes, when the payload has something to tell about them. */
  readonly probes?: { readonly cssCutOff?: number };
}

/** Ingest's answer to an accepted payload (docs/specs/collect-payload.md, "Answer"). */
export interface CollectAnswer {
  readonly status: 'stored' | 'duplicate';
  readonly payloadId: string;
  /** 1-based position of the payload in the session's evidence bundle (`stored` only). */
  readonly segment?: number;
  /**
   * Nonce for this page's next payload. A `stored` answer carries it; a `duplicate` answer carries
   * the same nonce only when the request came with the session cookie, so a resend of a stored
   * payload (for example from an evidence bundle) never yields an unused nonce. Without it the SDK
   * sends no follow-up payload.
   */
  readonly nonce?: string;
}

const MIB = 1024 * 1024;

/** Limits enforced by ingest; requests above them are rejected (docs/specs/collect-payload.md). */
export const PAYLOAD_LIMITS = Object.freeze({
  maxSignals: 512,
  maxSkipped: 512,
  maxBlobs: 128,
  maxRawRuns: 16,
  maxBlobBytes: 16 * MIB,
  maxInlineBlobBytes: 4 * MIB,
  maxCompressedBodyBytes: 4 * MIB,
  maxBodyBytes: 16 * MIB,
  /** JSON values of a body, counted as its `{`, `[` and `,` outside strings. */
  maxValues: 400_000,
  /** UTF-8 bytes of any string but `raw`, `rawRuns`, `err`, `page` and the `data` of blobs. */
  maxStringBytes: 256,
  // Per session: a payload that would take its session past either one is answered
  // `413 session-full` and goes to a new session. Uploaded blobs do not count toward them.
  maxSessionPayloads: 64,
  maxSessionBodyBytes: 16 * MIB,
});
