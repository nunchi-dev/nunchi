# Track W8 (launch assets): contract and CI proposals

- Track: W8, launch assets (detector extension, Radar crawler, documentation site)
- Status: proposed, waiting for the main session
- Date: 2026-12-02

## Contract changes

None are needed. W8 defines formats that only its own packages read, versioned where they live:

| Format                          | Defined in                                    | Version                         |
| ------------------------------- | --------------------------------------------- | ------------------------------- |
| Observer event batches          | `packages/extension/src/core/events.ts`       | `OBSERVER_PROTOCOL_VERSION = 1` |
| Findings (detector output)      | `packages/extension/src/core/findings.ts`     | `DETECTOR_VERSION = 0.1.0`      |
| Anonymous contribution (unused) | `packages/extension/src/core/contribution.ts` | `v: 1`                          |
| Radar run directory and report  | `radar/` (README, `report.ts`)                | `nunchi.radar.report/v0`        |

Findings refer to registry signals by id (`relatedSignals`, for example `audio.live.fft`) as plain
strings; the extension does not import the generated SDK constants, so registry changes cannot break
it. If another track starts reading these formats (W7 showing Radar reports, W5 analysing extension
exports), they should move into `schemas/` through the contract process, starting with
`schemas/radar-report.schema.json`.

## CI

Proposed changes to `.github/workflows/ci.yml` (owned by the main session).

### 1. Run the TypeScript job for `radar/` and `docs/site/`

The `ts` paths filter lists `packages/**` but not the new workspace packages, so a change that only
touches Radar or the documentation site would skip lint, typecheck, tests and build:

```yaml
ts:
  - *contracts
  - "packages/**"
  - "radar/**"
  - "docs/site/**"
  - "package.json"
  - "pnpm-lock.yaml"
  - "pnpm-workspace.yaml"
  - "tsconfig.base.json"
  - "biome.json"
  - "turbo.json"
```

### 2. Add a browser-test job

`pnpm test` runs unit tests only. The Playwright suites need browsers and run separately:

```yaml
# in changes.outputs
browser: ${{ steps.filter.outputs.browser }}
# in the paths filter
browser:
  - "packages/extension/**"
  - "radar/**"
  - "pnpm-lock.yaml"

browser:
  name: browser tests
  needs: changes
  if: needs.changes.outputs.browser == 'true'
  runs-on: ubuntu-latest
  steps:
    - uses: actions/checkout@v4
    - uses: pnpm/action-setup@v4
    - uses: actions/setup-node@v4
      with:
        node-version: 24
        cache: pnpm
    - run: pnpm install --frozen-lockfile
    - run: pnpm --filter @nunchi/extension exec playwright install --with-deps chromium firefox
    - run: pnpm --filter @nunchi/extension build
    - run: pnpm --filter @nunchi/extension test:e2e
    - run: pnpm --filter @nunchi/radar test:e2e # once the Radar pull request lands
```

and add `browser` to `ci-ok.needs`. The suites need no network: fixture sites are served from
memory (extension) or from a local server (Radar), and the browsers run behind a dead proxy.
Optionally cache `~/.cache/ms-playwright` keyed by the Playwright version.

### 3. Documentation site

Once `docs/site` is a workspace package, `pnpm build` in the `ts` job builds it and `pnpm test`
checks it. Publishing (for example to GitHub Pages) is a later decision.

## Root configuration

- `pnpm-workspace.yaml`: the Radar and documentation-site pull requests each add one line with their
  own path (`radar`, `docs/site`), as agreed.
- No change to `biome.json`, `turbo.json` or `tsconfig.base.json`. The W8 packages enable
  `allowImportingTsExtensions` and `erasableSyntaxOnly` in their own `tsconfig.json` because their
  scripts run directly with Node's TypeScript support (Node 22.18+ or 24).
- pnpm policies met without changing them: Playwright 1.65.2 was inside `minimumReleaseAge` on
  2026-12-02, so the packages ask for `^1.65.1`; esbuild needs an approved build script
  (`ERR_PNPM_IGNORED_BUILDS`), so they bundle with rolldown, which the lockfile already has through
  Vite.

## Offers to other tracks

- W2 (SDK render, audio, media): the observer's `audio.hidden-context` detector reports any live
  `AudioContext` left connected to the output at zero gain, which is the failure the plan's
  Bluetooth multipoint regression test (§10.4) guards against. The SDK's browser tests could run
  with `@nunchi/extension/observer-radar` injected and assert that no such finding appears.
