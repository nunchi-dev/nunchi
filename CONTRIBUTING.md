# Contributing to Nunchi

Thanks for your interest. Nunchi is pre-alpha: interfaces can change without notice until 1.0.

## Ground rules

- **Scope guard.** We welcome collection, capture, analysis and detection work. We do not accept
  features whose purpose is to evade detection or to present a spoofed fingerprint to third-party
  sites ([ADR 0004](docs/adr/0004-scope-guard.md)).
- **Raw first.** Every signal stores its raw values losslessly. Hashes and fingerprints are derived
  and must be recomputable from the raw record ([ADR 0002](docs/adr/0002-raw-evidence-first.md)).
- **Registry first.** Every signal is declared in [`registry/signals.yaml`](registry/signals.yaml)
  before its code lands.
- **Contracts first.** Shared contracts (registry, schemas, specifications) change through the
  [contract process](#contract-changes), never as a side effect of a feature.

## Development setup

| Area                                  | Toolchain                                                       | Commands                                                                          |
| ------------------------------------- | --------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| TypeScript (`packages/*`, `scripts/`) | Node.js 22.12+ (CI uses 24), pnpm 12 (pinned in `package.json`) | `pnpm install`, `pnpm lint`, `pnpm typecheck`, `pnpm test`                        |
| Registry and code generation          | Node.js                                                         | `pnpm registry:validate`, `pnpm codegen`, `pnpm codegen:check`                    |
| Go (`server/`)                        | Go 1.26+                                                        | `go vet ./...`, `go test ./...`, `gofmt -l .`                                     |
| Python (`analysis/`)                  | Python 3.11+, uv                                                | `uv sync`, `uv run ruff format --check .`, `uv run ruff check .`, `uv run pytest` |

## Branching model

Nunchi uses trunk-based development ([ADR 0006](docs/adr/0006-development-workflow.md)).

- `main` is the only long-lived branch. It is always releasable and protected: no direct pushes,
  no force pushes, linear history.
- Every change starts on a short-lived branch cut from `main` and merges back within a few days.

| Branch                                                         | Use                                                                          |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `feat/<scope>-<topic>`                                         | New functionality, for example `feat/sdk-canvas2d`                           |
| `fix/<scope>-<topic>`                                          | Bug fixes, for example `fix/server-clienthello-fragments`                    |
| `docs/…`, `refactor/…`, `test/…`, `build/…`, `ci/…`, `chore/…` | Named after the commit type                                                  |
| `track/w<N>-<topic>`                                           | A parallel implementation track (plan §9.1), for example `track/w1-sdk-core` |
| `release/<major>.<minor>`                                      | Maintenance of a released line; only after 1.0                               |

- Keep a branch current by rebasing on `main` (`git fetch && git rebase origin/main`), or by
  merging it (`git merge origin/main`) when you cannot force-push. Squash merges keep `main` linear
  either way.
- Stacked pull requests: after the base pull request is squash-merged, change the next pull
  request's base to `main` and update it from `main` as above.
- Unfinished work lands behind registry `status: planned` or `research`, or behind a feature flag,
  instead of waiting on a long-lived branch.

## Pull requests

- Every change reaches `main` through a pull request merged with **squash merge**. The pull-request
  title becomes the commit subject on `main`, so it must follow the
  [commit message format](#commit-messages); the `pr-title` workflow checks it.
- Required before merging: the `ci-ok` and `conventional title` checks are green and every review
  conversation is resolved. Branch protection does not require the branch to be up to date, so
  whoever merges checks that the pull request's head contains the current `main`; if it does not,
  the author updates the branch from `main` (see [Branching model](#branching-model)) and CI runs
  again.
- Every pull request is reviewed before it merges, including AI-assisted ones. While the project
  has a single maintainer, GitHub cannot require an approval (authors cannot approve their own pull
  requests), so review is a policy rather than a branch-protection rule.
- During the pre-alpha bootstrap the maintainer has delegated the review and merging of
  AI-assisted and Dependabot pull requests to an integrator agent. Such a pull request merges only
  when:
  - a multi-agent review has covered it and every finding was adversarially verified;
  - every confirmed critical, high or medium finding is fixed and the fix re-reviewed, until a
    review round confirms no new defect;
  - confirmed low findings are fixed or tracked as issues;
  - both required checks are green on a head commit that contains the current `main`.

  The squash commit names the delegation in a trailer (see
  [Sign-off](#sign-off-developer-certificate-of-origin)).

- Keep pull requests focused: one concern, ideally under 600 changed lines excluding generated
  files. Fill in the pull-request template.

## Commit messages

Commits follow [Conventional Commits 1.0](https://www.conventionalcommits.org/en/v1.0.0/):

```text
<type>(<scope>)!: <subject>

<body: what changed and why, wrapped at 100 characters>

BREAKING CHANGE: <what breaks and how to migrate>
Refs: #123
Signed-off-by: Your Name <you@example.com>
```

| Type       | Use for                                               |
| ---------- | ----------------------------------------------------- |
| `feat`     | New functionality (minor release)                     |
| `fix`      | Bug fixes (patch release)                             |
| `perf`     | Performance improvements                              |
| `refactor` | Code changes that neither fix a bug nor add a feature |
| `docs`     | Documentation only                                    |
| `test`     | Tests only                                            |
| `build`    | Build system, packaging, dependencies                 |
| `ci`       | CI configuration                                      |
| `chore`    | Maintenance that fits nowhere else                    |
| `revert`   | Reverting a previous commit                           |

- **Scope** (optional): `sdk`, `css-probes`, `demo`, `report-ui`, `extension`, `server`,
  `analysis`, `adapters`, `registry`, `schemas`, `contracts`, `repro`, `radar`, `deploy`, `docs`,
  `ci`, `deps`, `release`.
- **Subject**: English, imperative mood ("add", not "added"), no trailing period, at most 72
  characters. Dependabot cannot shorten its titles, so its pull requests may use `chore(deps): …`
  subjects of up to 150 characters; the `pr-title` check allows this only for Dependabot.
- **Breaking changes**: add `!` after the type or scope and a `BREAKING CHANGE:` footer. A signal
  whose raw shape changes bumps its registry `version`; an incompatible change also bumps the major
  version of `registryVersion`.
- **Co-authors**: credit pair programmers and AI assistants with `Co-Authored-By:` footers.

Examples:

- `feat(sdk): add canvas2d collector with noise detection`
- `fix(server): reassemble ClientHello records split across TCP segments`
- `feat(registry)!: split render.fonts into probed and local font lists`
- `docs(contracts): document collection-plan modes`

## Sign-off (Developer Certificate of Origin)

- Sign off every commit (`git commit -s`). By signing off you certify the
  [Developer Certificate of Origin](https://developercertificate.org/). External contributions
  without a sign-off are not merged.
- AI-assisted commits are authored under the human contributor's identity. The human adds the
  sign-off only after reviewing the change, at the latest in the squash commit. The bootstrap
  delegation below is the only exception.
- The repository requires sign-off on web-based commits, so a squash merge made through the GitHub
  web interface carries the merging maintainer's `Signed-off-by` automatically.
- Exception during the pre-alpha bootstrap: for pull requests merged under the delegation in
  [Pull requests](#pull-requests), the integrator adds the maintainer's `Signed-off-by` to the
  squash commit on the maintainer's standing instruction. The review behind that sign-off is the
  delegation's multi-agent review gate, not a personal review by the maintainer. These squash
  commits carry a `Delegated-merge: integrator agent, review round <n>` trailer; the first
  delegated merges (#1–#5, #9 and #13) predate the trailer.
- The bootstrap commits made before the first public push are exempt.

## Versioning and releases

Every published component follows [Semantic Versioning](https://semver.org/). Before 1.0, breaking
changes bump the minor version.

| Component            | Published to | Tag                                                |
| -------------------- | ------------ | -------------------------------------------------- |
| `@nunchi/sdk`        | npm          | `sdk-vX.Y.Z`                                       |
| `server` Go module   | Go proxy     | `server/vX.Y.Z` (Go requires the directory prefix) |
| `nunchi-analysis`    | PyPI         | `analysis-vX.Y.Z`                                  |
| `@nunchi/css-probes` | npm          | `css-probes-vX.Y.Z` (proposed)                     |
| Browser extension    | Stores       | `extension-vX.Y.Z` (proposed)                      |
| Signal registry      | —            | `registryVersion` in `registry/signals.yaml`       |

Releases are cut from `main` by release-please in manifest mode: it opens a release pull request
from the Conventional Commits since the last release, and merging it tags the component, writes its
changelog and publishes signed artifacts. It is set up before the first public release; until then
the root [CHANGELOG.md](CHANGELOG.md) is maintained by hand. The release workflow that builds, signs
and publishes a tagged component, and what has to be set up before it publishes, are described in
[docs/releasing.md](docs/releasing.md).

## Contract changes

Structural registry changes (adding, removing or renaming signals, `registryVersion`,
`registry/signals.schema.json`) and any change to `schemas/`, `docs/specs/` or the code generators:

1. Describe the change in an issue before coding. Parallel tracks propose it in
   `docs/proposals/<track>-contract.md`.
2. Record design-level decisions in an ADR under [`docs/adr/`](docs/adr).
3. In one pull request labelled `contract`, update the schema, the examples, the TypeScript, Go and
   Python contract types and the specification.
4. Run `pnpm registry:validate && pnpm codegen` and commit the regenerated files.

Updating the entry of a signal you are implementing is not a contract change: it belongs in the
implementing pull request, as described in the next section.

## Adding or changing a signal

1. Add or update the entry in `registry/signals.yaml`. Bump the entry's `version` whenever the
   collection logic or the raw shape changes. Set `status: implemented` in the same pull request
   that registers the collector or capture module: the registry tests require every implemented
   browser signal to have a collector and every registered collector to be implemented.
2. Run `pnpm registry:validate && pnpm codegen` and commit the regenerated files.
3. Implement the collector or capture module with tests. For signals CI keeps golden fixtures for
   (`repro: emulator`, or `goldenFixture: true`), add a fixture from a pinned environment in
   `repro/envs/`.
4. Document every raw field (type, unit, meaning) in the registry entry and cite your references.

Never edit generated files by hand: `packages/sdk/src/generated/**`,
`server/internal/contract/signals_gen.go`, `analysis/src/nunchi_analysis/contract/signals_gen.py`.

## Parallel implementation tracks

The [plan](docs/plan.md) (§9.1) splits the implementation into tracks W0–W9.

- One branch per track (`track/w<N>-<topic>`); a track changes only its own directories.
- Tracks never make contract changes directly; they propose them as described above. A track may
  update the registry entries of the signals it implements (`status`, raw-field documentation,
  `timeoutMs`, `version`) in its own pull requests.
- When a rebase conflicts in generated files or lockfiles, take the `main` side and regenerate them
  (`pnpm codegen`, `pnpm install`, `go mod tidy`, `uv lock`) instead of merging by hand.
- Tracks merge into `main` through small pull requests, in the integration order
  W0 → W3·W5 → W1·W2 → W4·W6 → W9 → W7·W8.

## Issues and labels

- Labels: `type:*`, `area:*` (matching the commit scopes), `track:w0` to `track:w9`, `contract`,
  `good first issue`, `help wanted`, `needs-triage`.
- Milestones: `M1 end-to-end` (SDK → server → bundle → analysis → UI), then one per release.

## Definition of done

- Tests added or updated (unit, golden fixture or replay as appropriate) and CI green.
- Documentation and specifications updated together with the change.
- For signal changes: registry updated and generated files regenerated.
- No real visitor data anywhere in the repository.
- SDK collectors follow the side-effect checklist (plan §7.5): contexts closed, GPU resources
  released, no permission prompts below tier T3.

## Data handling

Never commit real-visitor data. Fixtures must come from lab devices you control or from the
synthetic-cohort simulator, and live under `repro/fixtures/`.

## Security issues

See [SECURITY.md](SECURITY.md). Please do not open public issues for vulnerabilities.
