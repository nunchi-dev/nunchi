# Responsible use

## Detection, not evasion

Nunchi collects, stores, analyses and detects. It does not ship
([ADR 0004](/docs/adr/0004-scope-guard.md)):

- fingerprint spoofing or injection that presents stored or fabricated values to other sites,
  anti-detect browser profiles or evasion guides;
- covert permission bypasses, or permission-gated data collected without consent;
- respawning of identifiers a visitor deleted;
- localhost channels that link app identities to web visits;
- microarchitectural side channels or other exploits;
- storage of keystroke contents (timings and layout only).

The browser extension and Radar observe and report; they never alter what a page sees.

## Consent and the law

Fingerprinting is regulated. In the EU, Article 5(3) of the ePrivacy Directive and EDPB Guidelines
2/2023 cover it, so it needs consent unless strictly necessary. In Korea, device identifiers can be
personal information under the Personal Information Protection Act when they can be combined with
other data. In California, probabilistic identifiers are personal information and Global Privacy
Control must be honoured. Operators are responsible for consent and lawful use; get legal advice
for your deployment.

## Data handling

- Collection is tiered; permission-gated signals stay off without consent, research modules
  without a research agreement.
- Raw evidence about real visitors contains personal data: encrypt it, set retention periods and
  audit access.
- The repository never contains real visitor data. Fixtures come from lab devices or synthetic
  cohorts.

## Reporting

Radar reports describe observed behaviour with evidence; review reports that name companies before
publishing them. Report security issues privately as described in
[SECURITY.md](/SECURITY.md).
