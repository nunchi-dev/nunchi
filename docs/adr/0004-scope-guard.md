# ADR 0004: Scope guard: detection, not evasion

- Status: Accepted
- Date: 2026-12-02

## Context

Fingerprinting tooling is dual-use. The same knowledge that powers fraud and bot defence can be
turned into anti-detect browsers that impersonate other people's devices. Enterprises will not
adopt, and browser vendors and the privacy community will not support, a project that does both.
The reproducibility goal ([ADR 0002](0002-raw-evidence-first.md)) adds replay and emulation, which
must not become a spoofing capability.

## Decision

Nunchi collects, stores, analyses and detects. It does not ship:

- general-purpose fingerprint spoofing or injection that presents stored or fabricated values to
  third-party sites, anti-detect browser profiles, or evasion guides;
- covert permission bypasses, or collection of permission-gated data without consent;
- respawning of identifiers the visitor deleted (evercookie-style), or legacy supercookies;
- localhost channels that link app identities to web visits;
- microarchitectural side channels (Spectre-class, cache attacks) or other exploits;
- storage of keystroke contents (timings and layout only).

Replay and emulation exist only to test Nunchi's own pipeline: stored captures are fed to our
parsers and ingest, pinned environments regenerate values for our golden fixtures, and mock
runtimes live in test builds only. The offline environment emulator also feeds detector evaluation
and uniqueness estimates inside the analysis pipeline, within the limits of
[ADR 0007](0007-environment-emulator.md) (amended 2026-12-03).

## Consequences

- Pull requests whose purpose is evasion are declined, even when technically interesting.
- Detection research may describe evasion techniques in the abstract when that is needed to build
  or test a defence.
- The defensive extension in `packages/extension` observes and reports fingerprinting; it does not
  alter values.
