# Fingerprint Pro matching-policy model (`fingerprint-pro-matching-v1`, fidelity C)

A model of how Fingerprint Pro decided "same visitor or not" in the experiments of Luo, Ritter,
Savage and Voelker, "Understanding Server-side Commercial Fingerprinting" (WWW 2026, §4 and
Tables 3-6). It predicts the decision and the flags; it never computes, decodes or guesses a real
Fingerprint Pro identifier. Model visitor ids (`model-<hash>`) are local labels.

Code: [`matching.py`](../../analysis/src/nunchi_analysis/adapters/matching.py). Plan: §3.3 and
§5.5, where Nunchi's own matching engine borrows the same structure; this model lets the engine
be compared with the observed commercial behaviour (§5.8 "matching validation").

## Rules

`decide(previous, current)` applies, in order:

1. **Cookie first.** Same vendor cookie: same visitor, whatever changed. A browser, OS or
   platform change still raises the `tampering` flag; a language change raises `bot`.
2. **Flags.** Without the cookie, a tampering-class change (full user-agent change, platform,
   oscpu, vendor) is a new visitor with `tampering`; a Content-Language change is a new visitor
   with `bot`.
3. **Always new.** colorDepth or hardwareConcurrency changed: new visitor.
4. **Private mode** detected: lenient, same visitor.
5. **Normal-mode attributes** changed (Accept header, WebGL renderer/vendor, extensions, context
   attributes, unmasked strings, Math results): new visitor.
6. **Outside the /24.** Fonts, canvas or shader precision changed and the IP left the previous
   /24: new visitor. Inside the same /24 these changes are tolerated.
7. Otherwise: same visitor. User-agent version changes, screen resolution, Do Not Track, plugins,
   WebGL context parameters, AudioContext, emoji/MathML/font-preference boxes and deviceMemory
   never matter (Table 3, first row), and volatile attributes (Table 5) are not modelled.

`MatchingSession` applies the rules to a stream of visits, matching each visit against the most
recent visit of every known model visitor.

The first-party ID cookie behind rule 1 (`storage.persistence-audit` `firstPartyId`) exists only
for visitors who opt into the research contribution: the server then issues `nunchi_vid`
(HttpOnly) for at most the retention period (30 days), and writes a server-context record with
`firstPartyId` whenever a request carries it. The adapter reads only that server record: only
the server can vouch for the cookie, so a `firstPartyId` in a client record (which the SDK never
writes) is ignored rather than trusted for cookie-first matching. By
default there is none, so the adapter has no value and reports `missing` with detail `not-issued`
(report reason `unavailable`), as it does for any other input of the policy (IP, private mode);
a skipped or failed audit keeps its own reason. `MatchingSession` itself still accepts visits
without a cookie.

`env.privacy-traces` `privateMode` is `null` while no detector decides; the SDK leaves the verdict
to one, and none exists yet. `null` is unknown, neither a gap nor a detection: the adapter keeps
its value, reports `privateMode: null` in `components`, and rule 4 applies only to `true`.

## Tests

[`test_adapters_matching.py`](../../analysis/tests/adapters/test_adapters_matching.py) encodes
Table 3 as a regression test: for each attribute class and each condition (same IP, new IP outside
the /24, private mode) it checks "same visitor" and the flags, plus the cookie, /24 and session
behaviour.

## Assumptions and limits

- The paper changed one attribute and one condition at a time. Combinations it did not test (a
  private-mode visit from another /24, two classes changing at once) follow the rule order above.
- The paper's Table 3 labels its third column "VPN" while the text describes private mode; the
  model follows the text (research note `server-side-fp-www26.md`).
- The text says hardware changes raise the tampering flag while Table 3 lists hardwareConcurrency
  as a plain new ID; the model follows the table.
- IPv6 uses a /48 as the equivalent of the /24, an assumption: the experiments used IPv4.
- The model has none of Fingerprint Pro's server-side state, bot detection or IP reputation, and
  the experiments are from one period (2025): the vendor may have changed its policy since.
- Inputs: the vendor cookie maps to Nunchi's first-party visitor identifier
  (`storage.persistence-audit.firstPartyId`), private mode to `env.privacy-traces.privateMode`,
  headers and IP to the server capture (W9-contract.md).
