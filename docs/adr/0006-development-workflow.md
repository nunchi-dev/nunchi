# ADR 0006: Development workflow

- Status: Accepted
- Date: 2026-12-02

## Context

Nunchi is built in parallel tracks, partly with AI assistance, across three languages and one
shared contract layer. It is published as open source and aims at enterprise users, who expect a
predictable history, traceable changes and reproducible releases.

## Decision

1. **Trunk-based development.** `main` is the only long-lived branch, always releasable and
   protected (no direct or force pushes, linear history). Work happens on short-lived branches
   (`<type>/<scope>-<topic>`, `track/w<N>-<topic>`) that merge back within days.
2. **Squash merges through pull requests.** One pull request becomes one commit on `main`. The
   pull-request title is that commit's subject and must follow Conventional Commits; the `pr-title`
   workflow checks it.
3. **Conventional Commits 1.0** with a fixed list of scopes that mirror the repository areas, and
   English, imperative subjects of at most 72 characters.
4. **One required status check, `ci-ok`.** It aggregates the path-filtered CI jobs, so branch
   protection does not wait for jobs that a change did not trigger.
5. **Per-component Semantic Versioning** with release-please in manifest mode: `sdk-vX.Y.Z`,
   `server/vX.Y.Z` (required by Go for a module in a subdirectory) and `analysis-vX.Y.Z`; the
   registry keeps its own `registryVersion`.
6. **Developer Certificate of Origin** sign-off instead of a CLA. AI-assisted commits are signed
   off by the human who reviewed them.
7. **Contract changes** go through an issue or track proposal, an ADR when design-level, and one
   pull request that updates schemas, examples, all three languages and the specification.

## Consequences

- The history on `main` reads as a changelog, and release notes are generated from it.
- Required approvals are not enforced while there is a single maintainer, because GitHub does not
  let authors approve their own pull requests; review remains mandatory by policy. Enable required
  approvals as soon as a second maintainer joins.
- Long-running tracks must slice their work into small pull requests and hide unfinished parts
  behind registry status or feature flags.

## Alternatives considered

- **Git Flow** (`develop`, release and hotfix branches): more ceremony than a pre-1.0 project needs
  and slower integration of parallel tracks.
- **Merge commits**: preserve branch history but make `main` noisy and changelog generation harder.
- **Changesets**: good for npm-only monorepos, but Nunchi also releases a Go module and a Python
  package; release-please covers all three.

## Amendments

- 2026-12-03:
  - Branch protection requires two checks, `ci-ok` and `conventional title` (the `pr-title`
    workflow). It does not require branches to be up to date, so whoever merges checks that the
    pull request's head contains the current `main`.
  - Dependabot's `chore(deps)` titles may have subjects of up to 150 characters.
  - During the pre-alpha bootstrap the maintainer delegates review and merging of AI-assisted and
    Dependabot pull requests to an integrator agent. The agent adds the maintainer's sign-off on the maintainer's
    standing instruction and marks those squash commits with a `Delegated-merge:` trailer
    ([CONTRIBUTING.md](../../CONTRIBUTING.md#pull-requests)).
  - Points 3, 4 and 6 apply with these exceptions.
