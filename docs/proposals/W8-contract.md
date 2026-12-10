# Track W8 (launch assets): contract and CI proposals

- Track: W8, launch assets (detector extension, Radar crawler, documentation site)
- Status: decided by the main session on 2026-12-02 (see each section)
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

### Two meanings of "site" (decided, keep apart)

Radar and the extension tell sites apart by the Public Suffix List with its private section, as
browsers do: `a.github.io` and `b.github.io` are two sites (`siteOf`). An anonymous contribution
names the site of a page and of its scripts by the ICANN section alone, `github.io` for both
(`coarseSiteOf`), because a name under a private suffix can identify a person: a personal page
(`jane-doe.github.io`) or a home server under a dynamic DNS name. The two must not be unified.

### What the observer covers (decided)

The observer runs in the page's own realm and does not promise to withstand a page written against
it: there that cannot be won, and every attempt adds code that hurts ordinary pages. The extension
README's threat model says so.

- Covered: ordinary pages and fingerprinting scripts, including ones that wrap or replace built-ins
  and prototypes for their own reasons (polyfills, anti-tamper, generic stealth).
- Not covered: a page that targets this extension, by calling `Symbol.for('nunchi.observer')` or its
  hooks to make it act, calibrating stack depth or stopping the events it listens for. Such a page
  can hide from it or feed it false events. The popup says "nothing observed", never "nothing
  happened".

## CI

### 1. TypeScript job for `radar/` and `docs/site/` (decided)

The `ts` paths filter listed `packages/**` but not the new workspace packages, so a change that
only touched Radar or the documentation site would have skipped lint, typecheck, tests and build.
The main session allowed a one-line exception to the `.github/` ownership rule: the Radar pull
request adds `'radar/**'` and the documentation-site pull request adds `'docs/site/**'` to the
`ts` filter. Whichever merges second rebases on `main` and keeps both lines.

### 2. Browser tests (decided)

No separate browser job. W1's `sdk-browser` job (pull request #9) is generalised in one small CI
pull request after #9 is on `main`:

- its paths filter also lists `packages/extension/**` and `radar/**`;
- it runs `pnpm -r --workspace-concurrency=1 --if-present test:browser` instead of the SDK script
  alone, and installs the browsers every suite needs (Chromium, Firefox, WebKit);
- it stays one job with one entry in `ci-ok.needs`.

Every package with Playwright tests exposes them as `test:browser`, building first when it needs a
build: `@nunchi/sdk` (`tsc` then `playwright test`), `@nunchi/extension` (`node scripts/build.ts`
then Vitest) and `@nunchi/radar` (Vitest; it bundles the observer itself). The suites need no
network: fixture sites are served from memory (extension) or from a local server (Radar), and the
browsers run behind a dead proxy.

### 3. Documentation site

As a workspace package, `docs/site` is built by `pnpm build` and checked by `pnpm test` in the `ts`
job. Publishing (for example to GitHub Pages) is a later decision.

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

## Real-site crawl

Radar's base is the local synthetic web. One earlier run against public sites is frozen: no
figures, report or dataset are taken from it. Every new crawl of public sites needs the
maintainer's approval.

## Offers to other tracks

- W2 (SDK render, audio, media): the observer's `audio.hidden-context` detector reports any live
  `AudioContext` that a script reads while it is connected to the output at zero gain, which is the failure the plan's
  Bluetooth multipoint regression test (§10.4) guards against. The SDK's browser tests could run
  with `@nunchi/extension/observer-radar` injected and assert that no such finding appears.
