# ADR 0008: Values that grant access leave the page only hashed

- Status: Accepted (PR #113)
- Date: 2026-12-17

## Context

[ADR 0002](0002-raw-evidence-first.md) keeps every observation raw: hashing in the browser hides
injected noise and freezes today's normalization. A few values are not only identifiers but
capabilities: whoever knows them can act on the visitor's browser. The first one is the endpoint of
a push subscription (storage.push-endpoint, S4): a URL at the browser's push service, and a
subscription made without an application server key accepts pushes from anyone who has it. Kept raw,
it would sit in every evidence bundle, the server's raw store and any export made from it, for as
long as they are retained, and each copy could be used to reach the browser.

The signal only needs equality: is this the same subscription, and so the same browser profile, as
before on this site? The push service that issued it (FCM, Mozilla autopush, Apple) is the part with
diagnostic value, and it is not secret.

## Decision

1. A value that grants access to the visitor's browser or accounts (push endpoints today; tokens,
   capability URLs or keys if a signal ever meets one) does not leave the page as is. The collector
   sends the non-secret parts raw and the rest as a hash.
2. The hash is SHA-256 over a versioned prefix, the page origin and the value, joined by newlines
   (`nunchi/storage.push-endpoint/v1`, origin, endpoint). The page origin keys it: the same value
   gives the same hash on one site and does not match across sites. The prefix names the scheme, so
   a change gets a new prefix and a new signal version, as ADR 0002 asks of derivations.
3. Such signals say so in their registry notes, and this list grows only through this ADR:
   - storage.push-endpoint: `pushService` (the endpoint's origin) raw, `endpointSha256` hashed.
4. Everything else stays raw (ADR 0002). Being an identifier is not enough for an exception: the
   test is whether knowing the value lets someone act on the browser.

## Consequences

- The endpoint cannot be recomputed into a new derivation; only equality on one site remains. A
  study that needs the URL format itself would have to collect it under its own consent.
- Noise or a rotated subscription shows only as a changed hash, which is all the signal needs.
- Hashing in the browser needs no secret: an origin is public, so the hash protects the value from
  reuse, not from a guess of the full endpoint, which is long and random.
