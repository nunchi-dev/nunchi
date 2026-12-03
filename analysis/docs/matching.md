# Visitor matching v0 (`match-v0`)

`nunchi_analysis.matching.match(observation, candidates)` links one observation to a known visitor
(L5 `visitorId`) or declares it new, following plan §5.5 and the behaviour of Fingerprint Pro
measured in WWW '26 ([research note](../../docs/research/server-side-fp-www26.md)). It is a pure
function of its inputs; the caller supplies the candidates (latest profile, last activity and
first-party identifiers of each visitor) from its store.

## Profiles (`match-profile-v1`)

`profile_from_evidence(evidence, stored_id=…, observed_at=…)` extracts the attributes below from raw
records (field names: [W5-contract.md §5](../../docs/proposals/W5-contract.md)); tests and other
pipelines can build a `MatchProfile` directly. Unknown values are left out.

| Role         | Attributes (weight)                                                                                                                                                      | Treatment                                                         |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------- |
| hard         | `os`, `browser`, `cpuArch`, `colorDepth`, `pixelDepth`, `hardwareConcurrency`, `deviceMemory`, `maxTouchPoints`, `screenLong`, `screenShort`, `webglRenderer` (1 each)   | any difference drops the candidate                                |
| hard version | `browserVersion` (1)                                                                                                                                                     | a lower major than the candidate's drops it; an upgrade scores 0.95 |
| IP-sensitive | `canvas` (2), `fonts` (2, Jaccard), `shaderPrecision` (1)                                                                                                                | ignored inside the same /24 (/48); outside it, like hard          |
| soft         | `timeZone` (2), `languages` (2), `acceptLanguage` (1), `webglExtensions` (1, Jaccard), `webglParameters` (1), `math` (1), `audio` (1), `voices` (1.5, Jaccard), `plugins` (0.5, Jaccard), `availWidth` (0.5, relative distance) | scored                                                            |
| volatile     | `availHeight`, `availTop`, `outerWidth`, `outerHeight`, `screenX`, `userAgent`                                                                                           | never scored (WWW '26 table 5)                                    |
| context      | `ipPrefix`, `ja4`, `platform`                                                                                                                                            | blocking, IP context and flags                                    |

The WebGL attributes come from the WebGL 1 context of `render.webgl-params` (FingerprintJS's
shape): `webglRenderer` is its `unmaskedRenderer`, or `renderer` where Gecko reports the unmasked
value; `webglExtensions`, `shaderPrecision` (a digest of `shaderPrecisions`) and `webglParameters`
(a digest of `parameters`) read the same context. `fonts` is the set of families detected across
the `render.fonts` probe sets (`fonts-detected-v1`), and `plugins` the set of plugin names
(`env.navigator` version 2 reports plugins as objects).
`acceptLanguage` is the first `Accept-Language` request header, written as `{name, value}` objects
or `[name, value]` pairs. `screenLong` and `screenShort` are the larger and smaller of
`env.screen` `width` and `height`: Android reports both in the current orientation, so a visitor
who comes back with the phone rotated compares alike.

## Algorithm

1. **Stored identifier first**: if the observation's first-party identifier belongs to a
   candidate, link with method `stored-id` and score 1, whatever changed; an OS or browser change
   raises the `spoof` flag (Fingerprint Pro keeps the ID and flags tampering).
2. **Blocking**: candidates seen within 30 days that share at least two of IP prefix, JA4, WebGL
   renderer, time zone and screen size (long and short side).
3. **Hard rules** and **browser version** as in the table.
4. **IP context**: same /24 tolerates canvas, font and shader-precision changes; another prefix
   requires them to match.
5. **Private mode** (`env.privacy-traces` `privateMode`): only `os`, `browser`, `cpuArch`,
   `colorDepth` and `hardwareConcurrency` drop a candidate (WWW '26: in private mode only colour
   depth and core count changed the ID). The candidate must share the IP prefix or the time zone
   (`private-context` otherwise). The score covers the hard attributes and the locale (`timeZone`,
   `languages`, `acceptLanguage`), which private browsing does not change, and the decision is at
   most `probable`: without canvas, fonts and the other noise-prone attributes a same-model device
   elsewhere cannot be told apart. No collector estimates private mode yet (`env.privacy-traces`
   reports Brave only), so profiles from evidence leave it off; callers that know it build the
   `MatchProfile` with `private_mode=True`.
6. **Coverage**: the attributes that enter the score must carry at least half of the policy's
   weight (`min_coverage` 0.5 of 28.5, volatile attributes excluded) and three quarters of its
   hard weight (`min_hard_coverage` 0.75 of 12). A candidate that fails is dropped (`coverage`): a
   near-empty profile, from a payload with few signals or blocked collectors, would otherwise
   score 1.0 on the one or two attributes it shares. Attributes the score leaves out do not
   count: canvas, fonts and shader precision inside the same /24 (they are tolerated there, so
   even completely different values would count), the attributes private mode sets aside, and
   sets that are empty on both sides. Last, the two profiles must agree on distinctive
   evidence: `Σ wₐ·simₐ` over `canvas`, `fonts`, `webglRenderer`, `webglParameters`,
   `webglExtensions`, `audio` and `voices` held by both, whether scored or tolerated, must reach
   2 (`min_distinctive`), so canvas or fonts, or the WebGL context, or two other distinctive
   attributes must match. The user agent, screen, hardware and locale that every early payload
   carries are shared by every device of a model in a region; on their own they never link.
7. **Score**: `Σ wₐ·simₐ / Σ wₐ` over attributes both profiles have; `sim` is 1/0 for exact
   values, Jaccard for sets, `1 − |a − b| / max(|a|, |b|)` for numbers.
8. **Decision**: `link` at score ≥ 0.85, `probable` (hold, wait for more evidence) at ≥ 0.65,
   otherwise `new`. Ties go to the most recently seen visitor, then the smaller visitor id.
9. **Flags**: `spoof` also when the user agent's OS contradicts `navigator.platform`; `bot` when
   the primary languages of `Accept-Language` and `navigator.languages` differ.

## Audit record

`LinkDecision.as_dict()`:

```json
{
  "algo": "match-v0", "decision": "link", "method": "fuzzy", "visitorId": "v1", "score": 0.97,
  "candidates": 3, "rejected": { "v2": "hard:hardwareConcurrency", "v3": "ip-context:canvas" },
  "topFeatures": [ { "attribute": "timeZone", "weight": 2.0, "similarity": 1.0 } ],
  "flags": []
}
```

Weights and thresholds are hand-set starting points. Plan §5.5 replaces them with a model trained
on cookie-confirmed revisits (logistic regression first); that will be `match-v1`.

## Differences from Fingerprint Pro's observed behaviour

The plan's hard rules are stricter than what WWW '26 observed in a few places: screen resolution
and WebGL renderer changes keep Fingerprint Pro's ID in some conditions but drop the candidate
here, and browser downgrades are rejected. WebGL extensions, Math results and the Accept header
are scored softly rather than forcing a new ID in normal mode.
