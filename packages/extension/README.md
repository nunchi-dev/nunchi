# @nunchi/extension _(placeholder)_

Defensive browser extension that shows when a page fingerprints you. The first detector targets
"silent audio": an `AudioContext` graph routed to the output device at zero gain, as found on
AliExpress in 2026. Later detectors cover canvas and WebGL readbacks and font probing.

The extension observes and reports. It does not spoof values (see
[ADR 0004](../../docs/adr/0004-scope-guard.md)).

Owned by track W8 (launch assets).
