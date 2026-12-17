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
loopback server. An env spec's `network` is applied to that loopback (the container gets
`NET_ADMIN` for tc and `ip link`, and still no network): latency and jitter with tc/netem, half
per packet since a round trip crosses `lo` twice, packet loss per packet, and the MTU on `lo`.
With `proxy: http` the driver also runs a forward proxy on 127.0.0.1:8766 that relays only the
test page's origin and refuses `CONNECT`, and a prio qdisc shapes only the traffic to and from the
proxy port. Every run records what it measured (the page's fetch round trips, the qdisc, the TCP
round trip and segment size the server saw, the proxy's connections) and fails when one misses
the spec ([`../envs/README.md`](../envs/README.md)). Two values follow from the missing network and from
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

## `firefox/` (env `firefox-linux-llvmpipe`)

The same base image, digest, snapshot, fonts and Playwright as `chromium/`, with Playwright's
Firefox 159.0. What differs:

| Pinned        | How                                                                                                                                    |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| GPU           | Mesa llvmpipe with 128-bit vectors (`GALLIUM_DRIVER=llvmpipe`, `LP_NATIVE_VECTOR_WIDTH=128`), so its code does not follow the host CPU |
| Display       | Headless Firefox creates no GL context, so the driver runs it headed on Xvfb (`-nolisten tcp`) with the env spec's screen              |
| Colour        | `gfx.color_management.mode` 0: no colour management of canvas and image output                                                         |
| Canvas export | `privacy.baselineFingerprintingProtection.overrides` `-EfficientCanvasRandomization`, see below                                        |

Firefox's baseline fingerprinting protection adds a random chunk to every PNG a canvas exports
(the pixels stay the same), so `toDataURL` differed between runs; the override above turns that
one protection off in the lab browser. Firefox also resolves some globals lazily, so the order of
`env.api-surface`'s `globalInterfaces` varies from one run to the next while the set does not:
its golden records sort that list for Firefox (`UNORDERED_RAW` in `nunchi_repro.golden`).

## `webkit/` (env `webkit-linux`)

The same base and pins as `chromium/`, with Playwright's WebKit (WPE) build 2388. WebKit reports
a macOS Safari user agent and masks the WebGL renderer as "Apple GPU", so the env spec names no
`gpuBackend` and the runner checks no renderer marker.

All three images pin CPUs 0-3, and their content tags change only when their own build inputs
change. A local build behind a TLS-intercepting proxy needs that proxy's CA in the build (the
snapshot archive is fetched over HTTPS); the image id then differs from CI's, while the content
tag and the golden values do not.
