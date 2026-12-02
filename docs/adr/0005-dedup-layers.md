# ADR 0005: Layered duplicate-collection prevention

- Status: Accepted
- Date: 2026-12-02

## Context

Without deduplication, every page view runs every collector again. That wastes the visitor's CPU,
battery and bandwidth, repeats side-effect-prone APIs (audio, GPU), multiplies stored personal data
and inflates statistics with frequent visitors. Duplicates come from several places: page
navigation and reloads, several open tabs, transport retries, repeated network captures and
repeated identical content across sessions.

## Decision

Remove duplicates at five independent layers, specified in
[docs/specs/dedup.md](../specs/dedup.md):

1. **Collection plan**: the SDK sends an environment digest to `POST /plan`; the server answers
   `full`, `delta`, `heartbeat` or `none` from per-signal refresh rules (registry `refresh`,
   defaults by stability).
2. **Cross-tab single flight**: one tab per session collects (Web Locks, `localStorage` lease
   fallback).
3. **Idempotent transport**: every payload carries a `payloadId`; ingest stores each
   `(sid, payloadId)` once.
4. **Content-addressed storage**: identical content is stored once and referenced by SHA-256;
   repeated network captures are recorded with `occurrences`; payloads append bundle segments.
5. **Unit of counting**: statistics count each browser instance once per reporting window.

## Consequences

- The collect payload gains required fields (`payloadId`, `mode`, `envDigest`) and two schemas are
  added (plan request and collection plan). The registry gains `refresh` and `goldenFixture`, and
  the generated constants expose the effective values.
- The server must keep per-browser collection state to answer plans. When it cannot, the SDK falls
  back to `full` and layers 3 and 4 still apply.
- Fewer collections mean fewer side effects and less personal data, which supports the consent
  and retention commitments.

## Alternatives considered

- **Client-side throttling only**: fails when storage is cleared, across devices and in private
  modes, and the server cannot tell a duplicate from a new visit.
- **Server-side deduplication only**: the client still pays for every collection and repeats
  side-effect-prone APIs.
- **Deduplicating by fingerprint hash**: merges distinct users who share a fingerprint and splits
  one user whose volatile values change.
