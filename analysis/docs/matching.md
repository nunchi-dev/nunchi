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
| hard         | `os`, `browser`, `cpuArch`, `colorDepth`, `pixelDepth`, `hardwareConcurrency`, `deviceMemory`, `maxTouchPoints`, `screenWidth`, `screenHeight`, `webglRenderer` (1 each) | any difference drops the candidate                                |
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
or `[name, value]` pairs.

## Algorithm

1. **Stored identifier first**: if the observation's first-party identifier belongs to a
   candidate, link with method `stored-id` and score 1, whatever changed; an OS or browser change
   raises the `spoof` flag (Fingerprint Pro keeps the ID and flags tampering).
2. **Blocking**: candidates seen within 30 days that share at least two of IP prefix, JA4, WebGL
   renderer, time zone and screen size.
3. **Hard rules** and **browser version** as in the table.
4. **IP context**: same /24 tolerates canvas, font and shader-precision changes; another prefix
   requires them to match.
5. **Private mode** (`env.privacy-traces` `privateMode`): only `os`, `browser`, `cpuArch`,
   `colorDepth` and `hardwareConcurrency` drop a candidate, and the score covers the hard
   attributes only (WWW '26: in private mode only colour depth and core count changed the ID).
   No collector estimates private mode yet (`env.privacy-traces` reports Brave only), so profiles
   from evidence leave it off; callers that know it build the `MatchProfile` with
   `private_mode=True`.
6. **Score**: `Σ wₐ·simₐ / Σ wₐ` over attributes both profiles have; `sim` is 1/0 for exact
   values, Jaccard for sets, `1 − |a − b| / max(|a|, |b|)` for numbers.
7. **Decision**: `link` at score ≥ 0.85, `probable` (hold, wait for more evidence) at ≥ 0.65,
   otherwise `new`. Ties go to the most recently seen visitor, then the smaller visitor id.
8. **Flags**: `spoof` also when the user agent's OS contradicts `navigator.platform`; `bot` when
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
