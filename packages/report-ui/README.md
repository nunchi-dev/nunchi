# @nunchi/report-ui

Research dashboard over the analysis store. For one operating-system cohort at a time it shows:

- **Cohort overview**: sample size, share of unique fingerprints, the chance that two random
  browsers match (Simpson index) and fingerprint entropy, always next to the sample size.
- **Identifying power per signal**: single-measurement removal (SMR) and the Simpson index side by
  side, sorted by SMR, with every metric in a table view. As in Mozilla's measurement, entropy and
  Simpson do not predict SMR; the two charts make the difference visible.
- **Value distribution** of a chosen signal. Values seen fewer than `minCount` times (default 10)
  are folded into "other", and per-OS rows below it are left out (k-anonymity).
- **Consistency rules**: hit rates of the cross-layer rules (plan §5.7) and IP indicators, over the
  browsers each rule could be evaluated on.
- **Anomalies**: sessions where a rule fired, with the rule id, the finding and its parameters, and
  pseudonymous session ids; filterable by operating system (all by default, including families
  too small for a cohort row), kind and severity. The list loads on its own, so it is there even
  when no cohort reaches `minCount` yet.

Owned by track W7 (demo and report UI).

**Status: pre-alpha.** Until the analysis track serves statistics, the dashboard computes them from
a synthetic cohort in the browser and says so on screen. The read model and API are proposed in
`docs/proposals/W7-contract.md` (section 6); the JSON Schema draft is
[`src/data/report-stats.schema.json`](src/data/report-stats.schema.json).

## Development

```sh
pnpm --filter @nunchi/sdk build        # registry metadata comes from the SDK
pnpm --filter @nunchi/report-ui dev    # http://localhost:5173, sample data
pnpm --filter @nunchi/report-ui test
pnpm --filter @nunchi/report-ui build
```

`?os=` selects a cohort and `?lang=en|ko` the language (default: the browser's languages).

## Configuration

| Variable                   | Purpose                                                                                                        | Default                 |
| -------------------------- | -------------------------------------------------------------------------------------------------------------- | ----------------------- |
| `NUNCHI_REPORT_API_BASE`   | Statistics API (`/v1/stats`, `/v1/anomalies`): a URL, `//host/path`, or a path (`/` for the page's own origin) | empty: synthetic sample |
| `NUNCHI_REPORT_SOURCE_URL` | Source code link                                                                                               | the repository          |

## Layout

| Path                    | Content                                                                                    |
| ----------------------- | ------------------------------------------------------------------------------------------ |
| `src/data/model.ts`     | Report statistics types; schema draft next to it                                           |
| `src/data/source.ts`    | `StatsDataSource`, the sample source and the API client                                    |
| `src/mock/synthetic.ts` | Synthetic cohorts from correlated latent variables, shared with the tests                  |
| `src/mock/metrics.ts`   | Reference Simpson (unbiased), entropy, unique share and SMR used for the sample statistics |
| `src/ui/`               | Views; text goes through text nodes only                                                   |
| `src/i18n/`             | English and Korean messages (type-checked to have the same keys)                           |

## Accessibility and privacy

- Charts are HTML bars next to text values, each with a table view; nothing depends on colour,
  hover or a canvas. axe-core runs in the tests (jsdom) and was clean in a real browser in light and
  dark schemes at desktop and 375 px widths.
- No third-party scripts, fonts or analytics; a same-origin Content-Security-Policy and a
  post-build check (`scripts/check-dist.mjs`) enforce it. The page asks not to be indexed.
