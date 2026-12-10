# Pinned images

Container images that pin a browser build together with its fonts, locale, time zone and software
rendering, so that `repro: emulator` and `goldenFixture` signals produce identical raw values on
every run. Each image directory holds an `image.yaml` naming the env specs (`../envs/`) it serves;
the runner (`nunchi run`, `nunchi golden`, `nunchi probe` in [`../python`](../python)) builds the
image on first use and tags it with a hash of its build inputs (`nunchi-repro/<name>:<hash>`).

## `chromium/` (env `chromium-linux-swiftshader`)

| Pinned            | How                                                                                                         |
| ----------------- | ----------------------------------------------------------------------------------------------------------- |
| Browser build     | `mcr.microsoft.com/playwright/python:v1.65.3-noble` by digest: Chromium revision 1255 (159.0.x)             |
| Playwright        | `playwright==1.65.3` from PyPI with hashes (`requirements.txt`)                                             |
| OS packages       | Ubuntu archive snapshot `20261201T000000Z` (`apt-get --snapshot`): `fonts-noto-core`, `locales`, `iproute2` |
| Fonts             | Playwright's font set plus Noto core (`linux-base-noto`); `/opt/nunchi/image.json` digests all              |
| Rasterisation     | fontconfig without hinting or subpixel rendering; `--font-render-hinting=none`, `--disable-lcd-text`        |
| GPU               | SwiftShader through ANGLE (`--use-angle=swiftshader`)                                                       |
| Locale, time zone | `en-US`, `UTC` at the OS level and in the browser context                                                   |
| Screen            | 1920×1080, DPR 1, colour depth 24, light scheme (from the env spec)                                         |
| CPUs              | `--cpuset-cpus 0-3`: `navigator.hardwareConcurrency` is 4 on every host with at least 4 CPUs                |

The runner starts the container with `--network none`: the browser reaches only the driver's
loopback server. An env spec's `network.latencyMs` is applied with tc/netem on that loopback (half
of it per packet, since a round trip crosses `lo` twice; the container gets `NET_ADMIN` for this
and still no network), and every run records the measured round trip; a run whose round trip
misses the declared latency fails. Two values follow from the missing network and from
automation, and are part of the reference environment rather than defects: `navigator.onLine` is
`false` and `navigator.webdriver` is `true`.
`navigator.deviceMemory` follows the host's physical memory (cgroups do not change it), so values
that include it, such as FingerprintJS's `deviceMemory` component, are reproducible per host
class only. For this reason `env.hardware` is not a golden-fixture signal, and the golden records of
`engine.context-consistency` leave the value out. Likewise the container sees the host's motion
sensors through `/sys`, and the golden record of `hw.generic-sensors` leaves out what the sensors
answer.

The image holds no Nunchi code. The driver (`nunchi_repro.runner.driver`), the harness page and the
SDK build are mounted read-only at run time, so code changes never require an image rebuild.

Updating the browser: change the `FROM` line (tag and digest) and `requirements.txt` together,
rebuild, run `nunchi golden --runs 3`, review the changed fixtures and commit them with
`--update`. Browser binaries are never committed; CI will publish images by digest (proposal,
item 7).
