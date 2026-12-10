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

**Status: pre-alpha.** The page runs on generated sample data and says so on screen. With an API
(`NUNCHI_DEMO_API_BASE`) it shows the capture server's report of the connection, but it does not run
the SDK yet, so the browser part stays empty. The read model and the API are specified in
[visitor-report.md](../../docs/specs/visitor-report.md) and
[demo-api.md](../../docs/specs/demo-api.md).

## Trust and privacy

- A visit's results are kept on the server for at most one hour, only to show them. Contributing
  to the research dataset is an explicit opt-in that keeps them 30 days and sets a long-lived
  cookie, and "Delete my results" removes at once everything the browser's cookies reach. The page
  claims no more than an answer proves: what cleared or blocked cookies no longer reach stays until
  it expires, and the page says so.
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
pnpm --filter @nunchi/sdk build   # the demo imports the registry metadata from the SDK
pnpm --filter @nunchi/demo dev    # http://localhost:5173, sample data
pnpm --filter @nunchi/demo test
pnpm --filter @nunchi/demo build  # dist/: the page, share pages and Open Graph images
```

`?persona=` picks a sample browser (`windows-chrome`, `macos-safari`, `linux-firefox`,
`android-chrome`, `ios-safari`, `brave-vpn`, `headless-bot`, `antidetect`), `?lang=en|ko` the
language (default: the browser's languages), `?revisit=<testId>` a re-visit comparison.

## Configuration

Build-time variables (see [.env.example](.env.example)); the public domain is not decided yet, so
nothing is hard-coded:

| Variable                     | Purpose                                                                                                     | Default                    |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------- | -------------------------- |
| `NUNCHI_DEMO_PUBLIC_ORIGIN`  | Absolute URLs for share links and Open Graph tags                                                           | the page's own origin      |
| `NUNCHI_DEMO_API_BASE`       | Nunchi server API: a URL, `//host/path`, or a path (`/` for the page's own origin); empty means sample data | empty                      |
| `NUNCHI_DEMO_SOURCE_URL`     | "Read the server code" link                                                                                 | the repository's `server/` |
| `NUNCHI_DEMO_SAMPLE_PERSONA` | Sample browser shown without an API                                                                         | `windows-chrome`           |
| `NUNCHI_DEMO_PROBE_ZONE`     | DNS zone of the resolver probe (`-dns-zone`)                                                                | empty: no resolver probe   |

## Layout

| Path                          | Content                                                                                      |
| ----------------------------- | -------------------------------------------------------------------------------------------- |
| `src/data/model.ts`           | Visitor report types; JSON Schema draft in `src/data/visitor-report.schema.json`             |
| `src/data/source.ts`          | `DemoDataSource`, the only interface the UI depends on                                       |
| `src/data/sample-source.ts`   | Generated data that behaves like the API (layers arrive one by one, storage, re-visit tests) |
| `src/data/live-source.ts`     | Client for the proposed API (`/v1/report`, contribution, deletion, re-visit tests)           |
| `src/mock/`                   | Seeded sample personas and generators, shared with the tests                                 |
| `src/ui/`                     | Views; text goes through text nodes only, never `innerHTML`                                  |
| `src/i18n/`                   | English and Korean messages; the Korean file must have the same keys (type-checked)          |
| `src/share/`                  | Share card, pre-rendered share pages and the dependency-free Open Graph PNG renderer         |
| `src/audio/silent-replica.ts` | Research-mode replica with guaranteed cleanup                                                |

Switching from sample to live data is a configuration change: set `NUNCHI_DEMO_API_BASE` (to `/`
when the API is at the root of the page's own origin). `LiveDataSource` has a `collect` hook for
running the SDK on the page; nothing passes it yet.

## Accessibility

The tests run axe-core against the rendered page in jsdom; colour contrast, which needs layout, is
checked with axe-core in a browser (light and dark schemes, desktop and 375 px). The page works
without a mouse, keeps focus when sections update, respects `prefers-reduced-motion` and
`forced-colors`, and every chart has a text or table equivalent.
