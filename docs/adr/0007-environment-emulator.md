# ADR 0007: Environment emulator: offline only, no serializers

- Status: Accepted
- Date: 2026-12-03

## Context

Three jobs need inputs that real visitors cannot supply. Adapter and normalization tests need
signal sets with known answers. The consistency rules need tampered inputs with known ground truth
to measure detection and false-positive rates. Uniqueness estimates need a population before any
visitor data exists. An environment emulator, a generator that turns a described or sampled
environment into a signal set, covers all three (plan §6.9).

The same generator is one step away from an anti-detect tool. A source of coherent fake
environments becomes a spoofer as soon as something can present its output to a site: a browser API
shim, an automated browser, or a serializer that turns values into wire bytes.
[ADR 0004](0004-scope-guard.md) rules that capability out.

## Decision

Nunchi may include an environment emulator with this shape:

- It produces data objects in the collector's output shape, from a profile that is written by
  hand, recorded in the lab or sampled from a distribution.
- Its consistency model is the same artefact as the consistency rules: used forwards it generates
  coherent profiles, used backwards it flags tampered ones.
- It has three samplers, all seeded: `coherent` (respects the constraints), `adversarial` (breaks
  chosen constraints and tags them) and `replay` (loads a recorded profile).
- Only the offline pipeline consumes its output: normalization, adapters, evaluation (detector
  scoring, matching and uniqueness estimates) and reports. Bundles made from it carry
  `origin: synthetic` and never enter visitor datasets or statistics.

The emulator never includes:

- browser API implementations or shims, or automation that presents emulated values in a browser;
- any transmission of emulated signals, to the collection API or to anyone else's endpoint;
- serializers from values to wire bytes, such as a ClientHello, HTTP/2 or TCP option generator;
- export formats for external HTTP or TLS clients, automation frameworks or anti-detect tools;
- reproductions of a vendor's real identifiers (plan §5.8, grade D).

For the network layer this leaves parsers (bytes to values) and replay of lab captures through
them. A hypothetical configuration gets computed values only, for example its JA4 by the public
algorithm, never the bytes that would produce it. A synthetic bundle stores the configuration's
parsed fields (ClientHello fields, HTTP/2 settings, TCP options) as raw records, and its derived
network values are recomputed from those fields with the same functions the capture path uses.

## Consequences

- Detector evaluation, adapter tests and uniqueness estimates work without visitor data.
- No transport hook is left in the design. Requests to add one, or to add a serializer, are
  declined under [ADR 0004](0004-scope-guard.md) even when the stated use is testing.
- End-to-end, load and soak tests of capture and ingest keep using lab captures and the replay
  harness, not emulator output. The replay harness refuses bundles with `origin: synthetic`, so
  emulator output cannot be sent even to Nunchi's own ingest.
- Emulator code does not import the browser runner, the replay harness or an HTTP or TLS client;
  a CI check enforces this.
- Synthetic cohorts are not published as datasets: a set of coherent profiles is an anti-detect
  profile pack under ADR 0004. Demos and docs show aggregates and a few illustrative profiles.
- Adapter tests on emulator output are regression vectors only. Whether an exact (grade A) adapter
  matches the real library is still checked against golden vectors from that library (plan §5.8).
- The profile schema and the constraints follow the signal registry and need re-validation with
  browser releases.
