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

**Status: pre-alpha.** Unless it is pointed at a server's statistics (see
[Server statistics](#server-statistics)), the dashboard computes them from a synthetic cohort in the
browser and says so on screen. The read model and API are proposed in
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

| Variable                     | Purpose                                                                                                        | Default                 |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------- | ----------------------- |
| `NUNCHI_REPORT_API_BASE`     | Statistics API (`/v1/stats`, `/v1/anomalies`): a URL, `//host/path`, or a path (`/` for the page's own origin) | empty: synthetic sample |
| `NUNCHI_REPORT_SNAPSHOT_URL` | A statistics snapshot file (see below): a URL, `//host/path`, or a path; not together with the API base        | empty                   |
| `NUNCHI_REPORT_SOURCE_URL`   | Source code link                                                                                               | the repository          |

`NUNCHI_REPORT_*` values are built into the page. Three more variables reach only the Vite
configuration and the snapshot script, never the page:

| Variable             | Purpose                                                                                                    |
| -------------------- | ---------------------------------------------------------------------------------------------------------- |
| `NUNCHI_ADMIN_URL`   | The capture server's operator listener (`-admin-listen`), such as `http://127.0.0.1:9443`                  |
| `NUNCHI_ADMIN_TOKEN` | The listener's admin token (`NUNCHI_ADMIN_TOKEN` or `-admin-token-file`), if any: needed for the anomalies |
| `NUNCHI_STATS_TOKEN` | The listener's stats token (`NUNCHI_STATS_TOKEN` or `-stats-token-file`), used for `/v1/stats` when set    |

## Server statistics

The capture server serves `/v1/stats` and `/v1/anomalies` on its operator listener only. That
listener answers loopback `Host` names only, refuses a non-loopback `Origin` and may want a bearer
token. A page on another origin can read it directly only where the server lists that origin, and
then only `/v1/stats` (below). There are three ways to put its statistics on the dashboard.

**Through the dev or preview server**, on the machine that can reach the operator listener:

```sh
# packages/report-ui/.env.local
NUNCHI_REPORT_API_BASE=/
NUNCHI_ADMIN_URL=http://127.0.0.1:9443
NUNCHI_ADMIN_TOKEN=…       # or only NUNCHI_STATS_TOKEN=…, without the anomaly list

pnpm --filter @nunchi/report-ui dev      # or: build, then preview
```

The dev and preview servers answer `GET /v1/stats` and `GET /v1/anomalies` from `NUNCHI_ADMIN_URL`,
adding a token: the stats token for `/v1/stats` when it is set, else the admin token. They request
those two paths and nothing else: a request is relayed only when its path is exactly one of them, as
sent (no `..`, no encoded characters, nothing after it), and its query holds only that endpoint's
own parameters. Anything else under those paths gets 404. Only requests from this machine are
relayed, judged by the connection's address and the `Host` header both, so other devices get 404
even with `--host`; a request whose `Origin` is not the dev server's own, such as a page of another
dev server on `localhost`, gets 404 too. A program on this machine that sends no `Origin` can still
read the statistics through the dev server while it runs. The tokens stay in the Node process, and
the page never asks for one: when the listener refuses the relay's token, the relay answers 502
naming the variable to set, and the page shows that in place of the statistics or the anomaly list
(with only `NUNCHI_STATS_TOKEN`, the list says it needs `NUNCHI_ADMIN_TOKEN`).

**Directly from another origin**, where the server shares `/v1/stats` with the dashboard's origin
(`-stats-origins`, see `docs/specs/server-api.md`): build with `NUNCHI_REPORT_API_BASE` set to the
listener, such as `https://stats.example`, and start the server with a stats token
(`-stats-token-file`, or `NUNCHI_STATS_TOKEN`), which reads `GET /v1/stats` and nothing else. The
page sends no cookies, since the server answers another origin without
`Access-Control-Allow-Credentials`; when the listener answers 401, the page asks for the stats token
and sends it as `Authorization: Bearer`. The token is never built into the page: the reader types
it, and it is kept in that browser tab only (`sessionStorage`). Give readers the stats token, never
the admin token (`NUNCHI_ADMIN_TOKEN`), which also exports bundles and writes. The server lists no
anomalies to another origin, and the page says so in place of the list; use one of the other two
ways for it. A page on a public address that reads a loopback listener needs the browser's local
network permission, which Chrome asks for on an https page only; on an http page it refuses. A
listener with TLS on its own address works in all three engines.

**As a snapshot**, a static build that carries the statistics of one moment:

```sh
NUNCHI_ADMIN_URL=http://127.0.0.1:9443 NUNCHI_STATS_TOKEN=… \
  pnpm --filter @nunchi/report-ui build:snapshot
```

This reads the statistics, checks them against the schema, writes `dist/snapshot.json` and builds
the dashboard to read it. The stats token is enough for that; `--with-anomalies` (below) needs
`NUNCHI_ADMIN_TOKEN`. These variables may also come from `.env.local`; a
`NUNCHI_REPORT_API_BASE` there is ignored for this build. The page says when the snapshot was taken
and that it does not update. Before the server's first statistics upload, the snapshot has no
statistics and the page says so. `pnpm snapshot --out file.json` only writes the file, for a build
with `NUNCHI_REPORT_SNAPSHOT_URL` that points at it.

The anomaly list is left out unless you ask for it with `--with-anomalies` (up to
`--max-anomalies`, default 10 000). It holds pseudonymous session ids and network prefixes, and a
file does not follow the server: a session whose visitor withdrew or deleted it, or that reached the
end of the retention period, leaves the server's list at once but stays in the snapshot. The page
says so. Keep such a snapshot where only operators can read it, and take it again or delete it
within the retention period.

## Layout

| Path                    | Content                                                                                    |
| ----------------------- | ------------------------------------------------------------------------------------------ |
| `src/data/model.ts`     | Report statistics types; schema draft next to it                                           |
| `src/data/source.ts`    | `StatsDataSource`, the sample source, the API client and the snapshot reader               |
| `src/mock/synthetic.ts` | Synthetic cohorts from correlated latent variables, shared with the tests                  |
| `src/mock/metrics.ts`   | Reference Simpson (unbiased), entropy, unique share and SMR used for the sample statistics |
| `src/dev-proxy.ts`      | Dev and preview server forwarding to the operator listener                                 |
| `src/ui/`               | Views; text goes through text nodes only                                                   |
| `src/i18n/`             | English and Korean messages (type-checked to have the same keys)                           |

## Accessibility and privacy

- Charts are HTML bars next to text values, each with a table view; nothing depends on colour,
  hover or a canvas. axe-core runs in the tests (jsdom) and was clean in a real browser in light and
  dark schemes at desktop and 375 px widths.
- No third-party scripts, fonts or analytics; a same-origin Content-Security-Policy and a
  post-build check (`scripts/check-dist.mjs`) enforce it. The page asks not to be indexed.
