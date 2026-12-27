# CreepJS reference runs and variants

Stage 2 of [the CreepJS plan](../../../../../docs/adapters/creepjs.md): what CreepJS itself
computes, recorded so that the Python assembly
([`assemble.py`](../../../../src/nunchi_analysis/adapters/creepjs/assemble.py)) can be checked
against it bit for bit. Everything comes from CreepJS at commit
`10aa6724cd33a1015db1574211890518cd04f0cc` (MIT), whose files and hashes are in
[`pin.py`](pin.py).

| File                                                      | Content                                                                                                                           |
| --------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `../../fixtures/golden-creepjs/<engine>/fingerprint.json` | `window.Fingerprint`, the loose fingerprint `fp` that `creep` is built from                                                       |
| `../../fixtures/golden-creepjs/<engine>/creep.json`       | `window.Creep`, the stable fingerprint                                                                                            |
| `../../fixtures/golden-creepjs/<engine>/state.json`       | what `creep` depends on beyond `fp` (the `LowerEntropy` flags, Brave detection, privacy resistance) and the FP ID the page showed |
| `../../fixtures/golden-creepjs/<engine>/meta.json`        | the pinned files and hashes, browser version and preferences, image, launch and context options                                   |
| `../../fixtures/golden-creepjs/variants.json`             | for each variant of a reference `fp` and its verdicts, the members `creep` keeps and its FP ID                                    |
| `../../fixtures/golden-creepjs/firefox-defaults.json`     | what CreepJS decided in two runs of Firefox with its fingerprinting protection on                                                 |

The tests ([`test_creepjs_assemble.py`](../../test_creepjs_assemble.py)) require the Python
assembly to give `creep.json` and the FP ID from `fingerprint.json` and `state.json`, and the
members and FP ID of every variant.

## Reference runs

[`generate.py`](generate.py) opens CreepJS's own page in Chromium, Firefox and WebKit, in the
image and context of the other golden vectors ([`../README.md`](../README.md)). The page is
served from memory under `https://lab.nunchi.test/` and every other request is aborted.

CreepJS keeps the verdicts of `state.json` in module variables, so each engine runs a copy of
`creep.js` with one statement added after `window.Creep` is set (`exposeStatement` in
`meta.json`). Each engine also runs the published file once, and both FP IDs must equal the one
the page shows, so the added statement cannot have changed what CreepJS computed.

Firefox's fingerprinting protection randomizes canvas output in every session, which changes the
FP ID from run to run. The generator turns it off with three preferences (`browserPrefs` in the
Firefox `meta.json`); Chromium and WebKit run with none.

| Engine   | Version      | FP ID                                                              |
| -------- | ------------ | ------------------------------------------------------------------ |
| Chromium | 159.0.8154.6 | `1f7701966f6bf5f5c0eaa8aebaec1915255fd3266daa614289269972a4ffa863` |
| Firefox  | 159.0        | `287218c28de5025d725e41447d68154b07fb2f540009dd3f868439cd05f32e70` |
| WebKit   | 27.2         | `c09657da48e38fdd330b0ea7db1363e5a3acb7464ef2285a79b21acacf5b65d7` |

Two full runs gave the same three FP IDs, and a run on 2026-12-27 from a checkout of the pinned
commit wrote all nine files byte for byte as they are here.

### Firefox as a visitor has it

`generate.py --firefox-defaults` runs Firefox twice more with its preferences as shipped, and
writes what CreepJS decided each time to `firefox-defaults.json`: the FP ID, the `LowerEntropy`
flags, and the verdicts of the 2D canvas, WebGL, audio and fonts sections. In the run of
2026-12-27 the two FP IDs differ, because Firefox seeds its canvas noise per session, but CreepJS
took the same decisions as with the protection off: no section lied, the audio noise read 0, and
the flags were the same (`SCREEN` and `IFRAME_SCREEN`). So the noise reaches the FP ID only through
the canvas values, not through a verdict. The test checks that the file still says so.

## Variants

One page load takes only one path through the `creep` literal. [`variants.py`](variants.py)
covers the others: it lifts the literal and the helpers it calls (`caniuse`, `hashify`,
`getBraveUnprotectedParameters`, `hardenEntropy` and the rest) out of the pinned `creep.js`, runs
them in Node with each variant, and records what they give. There are 111 variants (38 Chromium,
35 Firefox, 38 WebKit; a variant is left out where an engine lacks the section it changes): one
section missing at a time, `lied` set per section, each kind of privacy resistance, distrusted
worker locales, low GPU confidence, each `LowerEntropy` flag alone, none and all of them, and
Brave's protection.

## Regenerating

From the repository root, with a checkout of the pinned commit's `docs/` at `CREEP` (leave out
`--source` and the mount to fetch the three files from GitHub; either way their SHA-256 must match
`pin.py`):

```sh
docker run --rm --ipc=host --cpuset-cpus=0-3 -v "$PWD:/work" -v "$CREEP:/creep:ro" -w /work \
  mcr.microsoft.com/playwright/python:v1.65.3-noble \
  bash -c 'pip install -q --break-system-packages playwright==1.65.3 && python analysis/tests/adapters/golden/creepjs/generate.py --source /creep'
python analysis/tests/adapters/golden/creepjs/variants.py --source "$CREEP"
```

Run `generate.py` once more with `--firefox-defaults` to rewrite
`firefox-defaults.json`.

`variants.py` needs Node 18 or later. Add `--engines chromium` to `generate.py` to regenerate one
engine. Bumping the pinned commit or a browser changes the outputs: regenerate both, rerun the
tests, and record the new versions here.
