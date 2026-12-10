# Vendor measurement-set models (fidelity B)

Every result of these models carries the note **"upper-bound model, not a real vendor ID"**.

A model's value is `digest(<adapter id>, measurements)`: the first 16 bytes (32 hex digits) of
SHA-256 over the canonical JSON (`canonical-json-v1`, the form W5 defines) of a vendor's
measurements as public research describes them, domain-separated by the adapter id. Vendors match fuzzily against server-side state (WWW '26: two thousand synthetic
fingerprints with distinct FingerprintJS hashes got only 67-76 % distinct Fingerprint Pro IDs), so
an exact hash over their measurement set overstates how unique a visitor is to them: it is an
upper bound, useful to compare vendors and protections on the same data (plan §5.6, §5.8). None of
these models reproduces, decrypts or predicts a vendor identifier (fidelity D is excluded).

Code: [`vendor_models.py`](../../analysis/src/nunchi_analysis/adapters/vendor_models.py).

## Sources

| Model                         | Source                                                                                                   | Measurements  |
| ----------------------------- | -------------------------------------------------------------------------------------------------------- | ------------- |
| `fingerprint-pro-model-v1`    | Ritter et al., CCS 2026, [appendix](https://fingerprinting.study/appendix.html) "Fingerprinter modeling" | 82            |
| `signifyd-model-v1`           | same                                                                                                     | 82            |
| `akamai-bot-manager-model-v1` | same                                                                                                     | 16            |
| `human-security-model-v1`     | Luo, Ritter, Savage, Voelker, WWW 2026, Figure 3                                                         | 27 attributes |
| `sift-science-model-v1`       | same                                                                                                     | 31 attributes |

Mozilla's models were built from Firefox telemetry and are what the published uniqueness numbers
(75.65 %, 60.88 %, 18.16 %) refer to. The CCS appendix ranks only the measurements that add
uniqueness (Fingerprint Pro reaches its final value at rank 52); the membership table lists all
82. WWW '26 Figure 3 lists every fingerprinting attribute the scripts sent, hashed ones included.

## Mapping rules

1. Each published measurement maps to the raw field it is a function of, or is listed as
   omitted with a reason. A test checks that the mapped and omitted names together equal the
   published list exactly, with no duplicates.
2. When a vendor's exact procedure is not public (Signifyd's canvas scenes 01/02/07/08, ClientRects
   and SVG probes, font variants F-I; HUMAN's audio graph and four canvases; Sift's three
   canvases), the measurement maps to the whole raw record of the matching Nunchi signal. A record
   that contains at least the same information keeps the hash an upper bound.
3. Several published names can share one model input (`covers`), for example the fourteen
   Signifyd ClientRects and SVG measurements read `render.domrect-svg` once.
4. "FPJS Canvas Image 1" and "2" are read as FingerprintJS's text and geometry images
   (`canvas_canvasdata12_fingerprintjs1` and `13_fingerprintjs2` in the appendix's measurement
   list): an interpretation, not stated by the appendix.
5. "CSS System Fonts" reads the computed font (`keyword`, `family`, `size`, `weight`, `style`) of
   each entry of `css.system-fonts` `keywords`. The rest of that record is Nunchi's own and
   changes with the page in one and the same browser: rendered sizes, generic families, and what
   tells whether two records may be compared. There is no such condition on `size`: a vendor's
   script sees a font size that page zoom changed, too.

## Omitted measurements

| Model                     | Omitted                                                           | Why                                                                                                     |
| ------------------------- | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Fingerprint Pro           | Allowlisted FPJS Probed Fonts                                     | the subset of FPJS Probed Fonts on Firefox's font allowlist; the full list carries the same information |
| Fingerprint Pro, Signifyd | WebGL Vendor Raw                                                  | a Firefox-internal unsanitized string; WebGL Vendor carries the web-visible values                      |
| Signifyd                  | Software-Rendered Canvas Image 1, 2, FPJS Canvas Image 2          | Firefox telemetry rendered the scenes again with its software backend; a page cannot choose the backend |
| Signifyd                  | Allowlisted Probed Fonts (Variants F-I)                           | allowlist subsets of the probed fonts                                                                   |
| HUMAN                     | Date.now()                                                        | a timestamp, not a browser property                                                                     |
| Sift                      | tamperedLanguage, tamperedResolution, tamperedOS, tamperedBrowser | consistency checks derived from measured attributes; no extra information for an exact hash             |
| Sift                      | character set                                                     | a property of the page                                                                                  |

"Use Document Colors" (a Firefox preference) is approximated through the `forced-colors` media
query, which the preference switches when it forces colours.

## Observations from the sources

- Sift's example request in WWW '26 (Figure 4) carries, next to its own parameters, a second set
  of `f`-prefixed values that look like FingerprintJS open-source components (for example an
  audio value of 35.7499... on Firefox, the FingerprintJS audio sum). The model does not rely on
  this; it is noted for whoever extends the Sift model.
- Akamai's real payload has 24 keys and 132 attributes (WWW '26); the CCS model keeps the 16
  measurements Firefox telemetry could observe. A second Akamai model from WWW '26 Figure 3
  (battery, window and functionality checks) is possible but would mix volatile attributes.

## Limitations

- The models cannot see server-side state, IP reputation or behaviour, which real vendors use.
- Measurements whose signals a track has not shipped yet produce `missing` until it does.
- WebGPU measurements read the `default` adapter request's entry of `render.webgpu`; a browser
  where `requestAdapter()` gives no adapter records them as `undefined`.
- Fingerprint Pro's "EME Enabled" is omitted: its only signal, `media.eme`, is T3 behind the
  encrypted-media consent, and a consent must not decide whether a model has a value.
- A feature the browser lacks is a measurement, not a gap: when the SDK skips a signal as
  `unsupported` (no WebGPU, for example), each measurement that needs it is recorded as
  `undefined` (`{"$js": "undefined"}` in the report) and the model still has a value, as the
  vendor's script would still report the browser. Other skips (consent, plan) leave the value
  `null` with `missing` items. A browser that has the WebGL interface but created no context
  writes `render.webgl-params` and `render.webgl-image` with `contextType: null` instead of a
  skip; every WebGL measurement, `Canvas WebGL Image` included, is `undefined` there too, and a
  record without `contextType` is `malformed`.
- Raw records may hold more than a vendor measures; the hash then splits visitors more finely than
  the vendor's exact hash would. That keeps the upper-bound property but widens the gap to reality.
