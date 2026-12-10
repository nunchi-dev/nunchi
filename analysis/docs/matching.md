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
| IP-sensitive | `canvas` (2), `fonts` (2, Jaccard), `shaderPrecision` (1)                                                                                                                | inside the same /24 (/48) a difference lowers the score; outside it, like hard |
| soft         | `timeZone` (2), `languages` (2), `acceptLanguage` (1), `webglExtensions` (1, Jaccard), `webglParameters` (1), `math` (1), `audio` (1), `voices` (1.5, Jaccard), `plugins` (0.5, Jaccard), `availWidth` (0.5, relative distance) | scored                                                            |
| volatile     | `availHeight`, `availTop`, `outerWidth`, `outerHeight`, `screenX`, `userAgent`                                                                                           | never scored (WWW '26 table 5)                                    |
| context      | `ipPrefix`, `ja4`, `platform`, `canvasNoise`                                                                                                                             | blocking, IP context, flags and the canvas noise verdict          |

The WebGL attributes come from the WebGL 1 context of `render.webgl-params` (FingerprintJS's
shape): `webglRenderer` is its `unmaskedRenderer`, or `renderer` where Gecko reports the unmasked
value; `webglExtensions`, `shaderPrecision` (a digest of `shaderPrecisions`) and `webglParameters`
(a digest of `parameters`) read the same context; a digest of an empty object is left out, since
every browser that reports `{}` would agree on it. `canvas` is the L1 hash of `render.canvas2d`
and `canvasNoise` the `canvas-noise-v1` verdict of the same record (`none`, `per-call`,
`per-site` or `unknown`). `fonts` is the set of families detected across
the `render.fonts` probe sets (`fonts-detected-v1`), and `plugins` the set of plugin names
(`env.navigator` version 2 reports plugins as objects).
`acceptLanguage` is the first `Accept-Language` request header, written as `{name, value}` objects
or `[name, value]` pairs. `screenLong` and `screenShort` are the larger and smaller of
`env.screen` `width` and `height`: Android reports both in the current orientation, so a visitor
who comes back with the phone rotated compares alike. `os`, `browser` and `browserVersion` are what
`ua-parse-v2` reads in the user agent. A value that has no canonical JSON form is not held.

## Algorithm

1. **Stored identifier first**: if the observation's first-party identifier belongs to a
   candidate, link with method `stored-id` and score 1, whatever changed; an OS or browser change
   raises the `spoof` flag (Fingerprint Pro keeps the ID and flags tampering). The rest of this
   list is fuzzy matching, for observations without a known identifier.
2. **Blocking**: candidates seen within 30 days that share at least two of IP prefix, JA4, WebGL
   renderer, time zone and screen size (long and short side).
3. **Hard rules** and **browser version** as in the table.
4. **IP context**: outside the same /24 (/48), canvas, fonts and shader precision must match like
   hard attributes (`ip-context:<attribute>`). Inside it a difference does not drop the
   candidate; it enters the score with similarity 0 (Jaccard for fonts).
5. **Private mode** (`env.privacy-traces` `privateMode`): only `os`, `browser`, `cpuArch`,
   `colorDepth` and `hardwareConcurrency` drop a candidate (WWW '26: in private mode only colour
   depth and core count changed the ID). The candidate must share the IP prefix or the time zone
   (`private-context` otherwise). The score covers the hard attributes and the locale (`timeZone`,
   `languages`, `acceptLanguage`), which private browsing does not change, and the decision is at
   most `probable`: without canvas, fonts and the other noise-prone attributes a same-model device
   elsewhere cannot be told apart. No collector estimates private mode yet (`env.privacy-traces`
   reports Brave only), so profiles from evidence leave it off; callers that know it build the
   `MatchProfile` with `private_mode=True`.
6. **Score**: `Σ wₐ·simₐ` over the attributes both profiles hold, divided by `Σ wₐ` over the
   attributes **either** profile holds (volatile attributes, and in private mode the attributes it
   sets aside, left out). `sim` is 1/0 for exact values, Jaccard for sets,
   `1 − |a − b| / max(|a|, |b|)` for numbers. Evidence that only one profile holds is not
   neutral: its weight stays in the denominator, so a profile that lacks half the evidence scores
   at most about one half against a full one. A value of the wrong type, and an empty set (no
   plugins, voices or extensions), count as not held.
7. **Coverage**: the attributes both profiles hold must carry at least half of the policy's
   weight (`min_coverage` 0.5 of 28.5) and three quarters of its hard weight
   (`min_hard_coverage` 0.75 of 12); otherwise too little was compared to say anything and the
   candidate is dropped (`coverage`). Only what entered the score counts: nothing skipped, set
   aside or held by one profile opens this gate.
8. **Hardware evidence**: a fingerprint links two profiles only when hardware-bound evidence
   agrees. The hardware-bound attributes are `canvas`, `webglRenderer` and `webglParameters`, in
   two groups: canvas, and the WebGL pair (renderer and parameters). A link needs all of:
   - none of the three differs between the profiles or is held by one profile only;
   - one group is held whole by both profiles;
   - canvas counts for its group only when `canvas-noise-v1` found both readouts unaltered
     (`canvasNoise` is `none` on both sides), and a `per-call` or `per-site` verdict on either side
     holds the link whatever the WebGL pair says.

   The user agent, screen, hardware counts, locale, fonts, audio and voices are shared by every
   device of one model with one software image (fonts, audio and voices follow the OS image and
   the browser build), so whatever they score, they give at most `probable`. Missing evidence
   cannot stand in for agreement: a profile without canvas and WebGL is never linked by
   fingerprint.
9. **Decision**: `link` at score ≥ 0.85 when the hardware evidence agrees and the observation is
   not in private mode; otherwise `probable` (a candidate: hold it and wait for more evidence) at
   ≥ 0.65, else `new`. Candidates rank by score, then the most recently seen visitor, then the
   smaller visitor id, and the decision is made on the first. When it is held, the result is
   `probable` with its reasons even if a candidate that scores lower could be linked: only the
   best-scoring candidate is ever linked.
10. **Flags**: `spoof` also when the user agent's OS contradicts `navigator.platform`; `bot` when
    the primary languages of `Accept-Language` and `navigator.languages` differ.

### Canvas that a defense changes

Firefox's resistFingerprinting and fingerprinting protection, Brave's farbling and Safari's
advanced fingerprinting protection add noise to canvas readouts
([browser defenses](../../docs/research/browser-defenses.md)). When the canvas changes on every
visit, `match-v0` does not link the visitor by fingerprint: inside the same /24 the candidate is
held as `probable` (`hardware-differs:canvas`, and `hardware-noise:canvas` where the verdict saw
the noise), and outside it the candidate is dropped (`ip-context:canvas`). That is the intended
result. Linking through a changing canvas means ignoring canvas, and then two devices of one model
with one software image can no longer be told apart. Noise keyed per site and session, and a blank
readout from a blocker, can agree between two different browsers, so a `per-site` verdict holds
the link too. A stored identifier still links such a visitor (step 1).

### Known limits

- Devices of one model with the same OS and browser build render alike, so their canvas and WebGL
  agree: two such devices that also share network, locale and every other attribute link. Only a
  stored identifier separates them.
- Some browsers report one WebGL renderer for every device (Brave 1.93 reports generic unmasked
  values; Firefox tests constant vendor and renderer strings). The WebGL pair of two such
  browsers agrees when their parameters do. A canvas that differs or carries a defense's noise
  still holds the link, but two such browsers without any canvas readout can link on WebGL.

## Audit record

`LinkDecision.as_dict()`:

```json
{
  "algo": "match-v0", "decision": "probable", "method": "fuzzy", "visitorId": "v1", "score": 0.93,
  "candidates": 3, "rejected": { "v2": "hard:hardwareConcurrency", "v3": "ip-context:canvas" },
  "held": ["hardware-differs:canvas"],
  "topFeatures": [ { "attribute": "fonts", "weight": 2.0, "similarity": 1.0 } ],
  "flags": []
}
```

`rejected` gives the reason each dropped candidate failed (`hard:<attribute>`,
`downgrade:browserVersion`, `ip-context:<attribute>`, `private-context`, `coverage`). `held` says
why the best scored candidate was not linked, so a report or a check can show what a `probable` or
`new` result lacked:

| Reason                           | Meaning                                                                               |
| -------------------------------- | ------------------------------------------------------------------------------------- |
| `hardware-differs:<attribute>`   | both profiles hold the hardware-bound attribute, with different values                |
| `hardware-one-sided:<attribute>` | only one profile holds it                                                             |
| `hardware-noise:canvas`          | `canvas-noise-v1` saw a defense's noise (`per-call`, `per-site`) on either side       |
| `hardware-unverified:canvas`     | the canvases agree but a noise verdict is not `none`, and the WebGL pair is not held by both |
| `hardware-absent`                | neither canvas nor the WebGL pair is held by both profiles                            |
| `private-mode`                   | the observation is in private mode                                                    |
| `score`                          | the score is below τ_high (0.85)                                                      |

`held` is empty for a link, and when every candidate was dropped.

Weights and thresholds are hand-set starting points. Plan §5.5 replaces them with a model trained
on cookie-confirmed revisits (logistic regression first); that will be `match-v1`.

## Differences from plan §5.5 and from Fingerprint Pro

- **Canvas inside the same /24.** Plan §5.5 step 5 tolerates canvas, font and shader-precision
  changes inside the same /24, as Fingerprint Pro did in WWW '26 (table 3). Here font and shader
  changes lower the score, and a canvas change holds the visitor as `probable` instead of linking
  it (review round 4): missing a revisit whose canvas changed with a browser update costs less
  than merging two people without hardware evidence. The plan follows once this rule passes
  review. For the same reason a held candidate is never passed over (review round 5): the
  visitor's own record is often held for an ordinary reason (a browser update changed the
  canvas, one WebGL step failed on a visit) and still scores best, while a colleague's device
  of the same model and image agrees on canvas and WebGL (see Known limits). Linking the
  colleague would merge two people, so the result holds the best-scoring candidate instead.
- **Privacy tools.** WWW '26 (table 4) found that Fingerprint Pro re-identified Brave and Canvas
  Blocker users on the same IP and passed Firefox's canvas noise by fuzzy matching. `match-v0`
  does not link such visitors by fingerprint (see above).
- **Hard rules.** Screen resolution and WebGL renderer changes keep Fingerprint Pro's ID in some
  conditions but drop the candidate here, and browser downgrades are rejected. WebGL extensions,
  Math results and the Accept header are scored softly rather than forcing a new ID in normal
  mode.

The comparison model of Fingerprint Pro's behaviour (`fingerprint-pro-matching-v1`, W9's adapters)
stays as it is; it describes the vendor, not this engine.
