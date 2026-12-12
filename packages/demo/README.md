# @nunchi/demo

Public "What sites see" page. It shows a visitor every signal Nunchi observes about them, layer by
layer, and explains what each one reveals:

- **Network**: IP and provider, TLS handshake (JA4), HTTP/2 fingerprint, TCP operating-system
  guess, DNS resolver, address seen through WebRTC.
- **Browser**: environment, installed fonts, GPU, canvas, audio, CSS system colours.
- **Verdicts**: bot or automation, spoofing or anti-detect browser, privacy tools, each with the
  rules that fired and the signals they compared.
- **Uniqueness**: "1 in N" within the visitor's operating-system cohort, always with the sample
  size, plus a shareable card.
- **Fingerprints**: the same raw signals run through other libraries' and services' algorithms
  (plan §5.8). Grade B and C values are labelled as research-based models, never vendor IDs.
- **Re-visit test**: open the page again in a private window or over a VPN and see whether the
  fingerprint alone links the two visits.
- **Research mode (tier T4)**: an opt-in replica of the August 2026 silent-audio fingerprint, which
  always closes its audio context.

Owned by track W7 (demo and report UI).

**Status: pre-alpha.** Without a capture server the page runs on generated sample data and says so
on screen. With one ([live data](#live-data)) it runs `@nunchi/sdk` in the visitor's browser and
shows the report that the server makes of it ([demo API](../../docs/specs/demo-api.md)).

## Trust and privacy

- A visit's results are kept on the server for at most one hour, only to show them. Contributing
  to the research dataset is an explicit opt-in that keeps them 30 days and sets a long-lived
  cookie. After "Delete my results" nothing that the browser's cookies reach can be read any more.
  Either way the last raw files leave the disk within about 70 minutes. The page claims no more than
  an answer proves: what cleared or blocked cookies no longer reach stays until it expires, and the
  page says so.
- In live mode the page reads the browser at consent tier T1 and no higher, and "What this page sent
  about your browser" lists what it reported about it: the script's requests word for word, and the
  test connections that the server's plan asked for (STUN and TURN servers, the resolver probe, and
  the loads of the CSS probes, as far as the browser lists them). The page says what those loads
  tell: each gives the server one answer about what the browser has, lacks or supports.
- The page collects only for the session that the last report of the server named, which the visitor
  can see and delete. So a browser that keeps no cookies sends no values. The tabs of a browser open
  and delete the session one after another; in a browser without Web Locks a page waits for a second
  report, two seconds after the first. A tab whose cookie comes to name another session all the same
  ends what it collects and starts again for that one.
- Deleting stops the page at once, whatever comes of the deletion: nothing more is sent by this
  page, a retry, a `pagehide` beacon or a later page of the tab, and the other open tabs of the
  visit stop as well.
- No third-party scripts, fonts or analytics. A Content-Security-Policy allows same-origin code
  only, and `scripts/check-dist.mjs` fails the build if the output references another origin.
  Beyond the page's origin the policy names exactly the deployment's own endpoints: the API
  origin, the capture server's CSS probe path (`/cp/`) when the API has another origin, and the
  resolver probe hosts `https://*.r.<zone>` of `NUNCHI_DEMO_PROBE_ZONE`
  ([demo API](../../docs/specs/demo-api.md)). Without the zone the browser blocks the resolver
  probe and the report's DNS part stays unavailable.
- Share links and images carry only the operating system and a rounded "1 in N" bucket, never the
  fingerprint.
- Research mode runs only after an explicit opt-in and a click; nothing from it leaves the browser.
- Sample data uses documentation address ranges only; there is no real visitor data here.

## Development

```sh
pnpm --filter "@nunchi/demo^..." build  # the packages that the demo imports, once
pnpm --filter @nunchi/demo dev    # http://localhost:5173, sample data
pnpm --filter @nunchi/demo test
pnpm --filter @nunchi/demo build  # dist/: the page, share pages and Open Graph images
pnpm --filter @nunchi/demo test:browser  # the live page in Chromium, Firefox and WebKit; needs Go and uv
```

`test:browser` builds the capture server and the demo, starts both on localhost
(`test/browser/stack.mjs`) and opens the page. The tests of `test/browser/chain.spec.ts` start the
[analysis worker](../../analysis/docs/worker.md) as well; the others hand in analyses of their own.
Install the browsers once with
`pnpm --filter @nunchi/demo exec playwright install`.

`?persona=` picks a sample browser (`windows-chrome`, `macos-safari`, `linux-firefox`,
`android-chrome`, `ios-safari`, `brave-vpn`, `headless-bot`, `antidetect`), `?lang=en|ko` the
language (default: the browser's languages), `?revisit=<testId>` a re-visit comparison.

## Live data

Set `NUNCHI_DEMO_API_BASE` for the build, and start a capture server that lists the page's origin in
`-allowed-origins`. It has to take the visitor's connections itself: behind a proxy it would show
the proxy's fingerprint. For example, with the page on `https://localhost:4443` and a certificate
for localhost that your browser accepts:

```sh
# The capture server, on https://localhost:8443
cd server && go run ./cmd/nunchi-server -tls-cert cert.pem -tls-key key.pem \
  -allowed-origins https://localhost:4443

# The packages that the page imports, once
pnpm --filter "@nunchi/demo^..." build
# The page: serve packages/demo/dist on https://localhost:4443 with any static file server
NUNCHI_DEMO_API_BASE=https://localhost:8443 pnpm --filter @nunchi/demo build
```

- The page and the API have to be on one site, or the browser does not send the session cookie. Two
  ports of localhost are one site, when both speak HTTPS.
- Served by the capture server itself (`-site packages/demo/dist`), the page has its API on its own
  origin: build it with `NUNCHI_DEMO_API_BASE=/`, and list that origin in `-allowed-origins` too.
- Serve the files below `assets/` with `Access-Control-Allow-Origin: *`. One of the SDK's
  measurements runs in a sandboxed frame, whose origin is opaque; without the header only that
  measurement is missing.
- Verdicts, uniqueness and the fingerprints come from the analysis worker. Until it has run, the
  page says "not analysed yet", or that what it shows comes from an earlier analysis. Figures of
  uniqueness also need at least ten other browsers with the visitor's operating system in the
  research dataset.
- The resolver probe's URL carries the port that browsers reach the server's TLS on. When that is
  not 443, give it with the zone, for example `NUNCHI_DEMO_PROBE_ZONE=probe.example.net:8443`:
  otherwise the page's content security policy blocks the probe.

## Configuration

Build-time variables (see [.env.example](.env.example)); the public domain is not decided yet, so
nothing is hard-coded:

| Variable                     | Purpose                                                                                                     | Default                    |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------- | -------------------------- |
| `NUNCHI_DEMO_PUBLIC_ORIGIN`  | Absolute URLs for share links and Open Graph tags                                                           | the page's own origin      |
| `NUNCHI_DEMO_API_BASE`       | Nunchi server API: a URL, `//host/path`, or a path (`/` for the page's own origin); empty means sample data | empty                      |
| `NUNCHI_DEMO_SOURCE_URL`     | "Read the server code" link                                                                                 | the repository's `server/` |
| `NUNCHI_DEMO_SAMPLE_PERSONA` | Sample browser shown without an API                                                                         | `windows-chrome`           |
| `NUNCHI_DEMO_PROBE_ZONE`     | DNS zone of the resolver probe (`-dns-zone`), with its HTTPS port when that is not 443                      | empty: no resolver probe   |

## Layout

| Path                          | Content                                                                                      |
| ----------------------------- | -------------------------------------------------------------------------------------------- |
| `src/data/model.ts`           | Visitor report types; JSON Schema in `schemas/visitor-report.schema.json`                    |
| `src/data/source.ts`          | `DemoDataSource`, the only interface the UI depends on                                       |
| `src/data/sample-source.ts`   | Generated data that behaves like the API (layers arrive one by one, storage, re-visit tests) |
| `src/data/live-source.ts`     | Client for the API (`/session`, `/v1/report`, contribution, deletion, re-visit tests)        |
| `src/collect/sdk.ts`          | Runs the SDK in live mode and keeps the text of what it sends                                |
| `src/data/turn.ts`            | Has one open tab of a browser at a time open or delete the session                           |
| `src/visits.ts`               | What the open tabs of a browser tell one another about the visit                             |
| `src/mock/`                   | Seeded sample personas and generators, shared with the tests                                 |
| `src/ui/`                     | Views; text goes through text nodes only, never `innerHTML`                                  |
| `src/i18n/`                   | English and Korean messages; the Korean file must have the same keys (type-checked)          |
| `src/share/`                  | Share card, pre-rendered share pages and the dependency-free Open Graph PNG renderer         |
| `src/audio/silent-replica.ts` | Research-mode replica with guaranteed cleanup                                                |

## Accessibility

The tests run axe-core against the rendered page in jsdom; colour contrast, which needs layout, is
checked with axe-core in a browser (`test:browser`: light and dark schemes, desktop and 375 px). The
page works without a mouse, keeps focus when sections update, respects `prefers-reduced-motion` and
`forced-colors`, and every chart has a text or table equivalent.
