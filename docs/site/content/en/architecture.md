# Architecture

This page describes the data flow. The server keeps its evidence in files and its sessions in Redis or
in memory; ClickHouse and PostgreSQL, where an operator names them, hold copies of the analysis
worker's dataset index. The [status table](/README.md#status) lists each feature with its stage.

```text
browser                     capture server (Go)               storage and analysis
SDK collectors ──collect──▶ TLS, HTTP/2, HTTP/3, TCP SYN, ──▶ evidence bundles
CSS-only probes             STUN, DNS, ingest                 ClickHouse, PostgreSQL
                                                              analysis (Python): hashes,
                                                              uniqueness, linking, rules
                                                                        │
                                                       reports and dashboards ◀┘
```

The SDK collects browser signals and posts their raw values; the capture server records what the
connection itself reveals (TLS ClientHello, HTTP/2 settings and header order, TCP SYN, QUIC, DNS
resolver, STUN). Both end up in one evidence bundle per session, and the analysis derives
identifiers and verdicts from it.

## SDK

`collect()` from [`@nunchi/sdk`](/packages/sdk/) collects once per page, in one tab at a time, for a
session that the server issued:

1. It asks the server for a collection plan, which names the signals that are due. Without an
   answer within 1.5 seconds it collects all of them.
2. It runs the collectors in phases. Some also run in workers and in a sandboxed iframe, since
   what a spoofed browser reports can differ between them.
3. It posts the raw values. What the server does not acknowledge is sent again, if need be by a
   later page in the same tab, and only under the consent the visitor gives then.

A collector that fails or takes too long never breaks the run: the payload says so, and lists the
signals that were skipped and why.

`consentTier` sets the highest tier collected, T1 by default. T2 signals wait for the visitor's
first interaction, T3 signals run once the visitor has granted their permission in your consent
interface (`collectAfterConsent()`), and T4 is research mode. The collector of WebRTC network
addresses is not in the default set.

Each T3 signal names the permissions it needs, and the
[SDK README](/packages/sdk/README.md#registering-collectors) lists which name opens which signal.
A name is the consent you collected, not always a browser prompt: `notifications` lets the SDK
read existing push subscriptions, which shows no prompt.

## Signal registry

Every signal is declared in [`registry/signals.yaml`](/registry/signals.yaml) before its code
lands: id, tier, stability, reproducibility class, raw fields and references. TypeScript, Go and
Python constants are generated from it. See the
[registry specification](/docs/specs/signal-registry.md).

| Tier | Meaning                                        | Default         |
| ---- | ---------------------------------------------- | --------------- |
| T0   | Passive, server side, no JavaScript            | on              |
| T1   | JavaScript without permissions or side effects | on              |
| T2   | Needs interaction or time                      | after a gesture |
| T3   | Needs explicit per-feature consent             | opt-in          |
| T4   | Research only: costly or risky                 | research mode   |

## Evidence bundles

A bundle stores everything observed in a session losslessly: client signals, binary artefacts
(canvas PNGs, audio buffers), raw network captures, and derived values as a recomputable cache. A
manifest lists every file with its SHA-256 under a Merkle root. See the
[evidence-bundle specification](/docs/specs/evidence-bundle.md).

## Reproducibility

Every derived value can be recomputed from raw evidence. Signals are classed by how they can be
reproduced: `emulator` (regenerated bit for bit in pinned browser images), `raw` (bound to
hardware or the network, replayed from captures) and `statistical` (compared as distributions).

## Duplicate collection

Collection plans, single-flight across tabs, idempotent transport, content-addressed storage and a
counting unit keep the same browser from being collected or counted twice. See the
[specification](/docs/specs/dedup.md).

## Decisions

Architecture decisions are recorded as [ADRs](/docs/adr/).
