# ADR 0003: Apache License 2.0

- Status: Proposed (to be confirmed by the project owner before the first public release)
- Date: 2026-12-02

## Context

Nunchi targets enterprise adoption (fraud and bot defence teams) and an open research community.
The license has to pass corporate legal review quickly, protect contributors and users against
patent claims, and allow commercial support offerings around the project.

## Options

| License                | For                                                                   | Against                                                  |
| ---------------------- | --------------------------------------------------------------------- | -------------------------------------------------------- |
| Apache-2.0             | Permissive, explicit patent grant, widely pre-approved by enterprises | Allows closed forks and hosted competitors               |
| MIT                    | Simplest permissive license                                           | No explicit patent grant                                 |
| AGPL-3.0               | Hosted forks must publish changes                                     | Banned or restricted in many enterprises; slows adoption |
| BSL / source-available | Protects a commercial offering                                        | Not open source (OSI); community and enterprise friction |

## Decision (proposed)

- Code: Apache License 2.0, with a `NOTICE` file.
- Documentation and published datasets: CC BY 4.0 (to be added with the first dataset).
- Contributions: Developer Certificate of Origin sign-off (no CLA).

## Consequences

- Until this ADR is accepted, external contributions are not merged, so relicensing stays simple.
- Third-party code with incompatible licenses must not be vendored. In particular, check the
  licenses of JA4+ (FoxIO License 1.1 beyond JA4 itself), FingerprintJS v4 (BSL 1.1) and p0f before
  reusing any of their code or databases.
