# Releasing

The release workflow ([`.github/workflows/release.yml`](../.github/workflows/release.yml)) builds
every published component from a tag pushed on a commit of `main`, describes it with a CycloneDX SBOM, signs it with Sigstore
and attests its SLSA build provenance. It publishes nothing until a maintainer turns publishing on
(see [Turning publishing on](#turning-publishing-on)); until then a release tag produces signed
artifacts in the workflow run and nothing else.

Status: **prepared, not in use.** No component has been released. The npm packages are still
marked `"private": true` and the Python package carries the classifier `Private :: Do Not Upload`,
which npm and PyPI refuse, and the decisions listed under [Open decisions](#open-decisions) come
first.

## Components and tags

A tag names one component and the version its manifest holds. The workflow refuses a tag whose
version differs from the manifest, and a tag on a commit that `main` does not contain, so bump the
manifest in a pull request first, then tag the merged commit on `main`. That check guards against
mistakes only: a tag push runs the workflow of the tagged commit, so a commit that is not on `main`
can carry a workflow without the check and still be built and signed. What stops that is a rule
that lets only maintainers create release tags (a tag ruleset), one of the
[open decisions](#open-decisions); environment rules still hold back the publishing jobs.

| Component            | Manifest                           | Tag                            | Artifacts                                                                                            |
| -------------------- | ---------------------------------- | ------------------------------ | ---------------------------------------------------------------------------------------------------- |
| `@nunchi/sdk`        | `packages/sdk/package.json`        | `sdk-vX.Y.Z`                   | npm tarball                                                                                          |
| `@nunchi/css-probes` | `packages/css-probes/package.json` | `css-probes-vX.Y.Z` (proposed) | npm tarball                                                                                          |
| `server` Go module   | the tag itself                     | `server/vX.Y.Z`                | `nunchi-server_<version>_linux_{amd64,arm64}.tar.gz` (binary, LICENSE, NOTICE, README, CSS catalogs) |
| `nunchi-analysis`    | `analysis/pyproject.toml`          | `analysis-vX.Y.Z`              | wheel and sdist                                                                                      |
| Browser extension    | `packages/extension/package.json`  | `extension-vX.Y.Z` (proposed)  | Chrome/Edge and Firefox zips (`pnpm --filter @nunchi/extension package`)                             |

The `sdk`, `server` and `analysis` tags are those of [CONTRIBUTING.md](../CONTRIBUTING.md#versioning-and-releases);
the `css-probes` and `extension` tags are proposed here. Go reads the `server` module straight from
the repository through the Go module proxy, so a `server/v` tag publishes the module as soon as it
is pushed, whatever the workflow does: push one only when the release is meant.

There is no container image yet: `deploy/server.Dockerfile` is built by CI but not pushed anywhere.

## What every run produces

1. **plan** runs the release scripts' tests and works out what to build
   ([`.github/release/versions.mjs`](../.github/release/versions.mjs)).
2. **npm packages, nunchi-server, python package, browser extension** build the artifacts and a
   CycloneDX 1.6 SBOM beside each one, `<artifact>.cdx.json`
   ([`.github/release/sbom.mjs`](../.github/release/sbom.mjs)). An SBOM lists what the artifact
   carries: runtime npm dependencies, the Go modules linked into the binary (read from the binary
   itself), the Python requirements outside the dev group, and the libraries bundled into the
   extension. The wheel and the sdist each get one, listing the same requirements. The extension's
   source archive (the one addons.mozilla.org asks for) is the source itself and has none.
3. **collect** validates every SBOM against the CycloneDX 1.6 schema, writes `SHA256SUMS` and
   uploads everything as the `release-dist` workflow artifact.
4. **sign and attest** (release tags, or a manual run on a branch with _sign_) writes one SLSA v1 build
   provenance attestation for all files (GitHub artifact attestations) and a Sigstore bundle,
   `<file>.sigstore.json`, for each file, signed by cosign without keys under this workflow's
   identity. The provenance bundle is also saved as `provenance.intoto.sigstore.json`. The result is
   the `release-signed` workflow artifact.

Every other run is a **dry run**: pushes to `main`, a weekly run, pull requests that change what
the release builds from (the workflow and its scripts, the npm packages, the server's module and
command, the Python project, the lockfiles), and manual runs, even when started on a tag. A dry run
builds every component with the versions in their manifests (the server as `0.0.0-dev+<commit>`),
runs steps 1 to 3 and publishes nothing. It signs only when it is started by hand on a branch with
_sign_ ticked, because signing writes public entries to the Sigstore transparency log; a manual run
on a tag never signs, so a signature whose identity names a tag comes from a tag push.

The Scorecard workflow ([`.github/workflows/scorecard.yml`](../.github/workflows/scorecard.yml))
runs the OpenSSF Scorecard checks on pushes to `main`, weekly and when branch protection changes,
and uploads the findings to the repository's code scanning alerts and as a workflow artifact. It publishes the score to the OpenSSF API only when
`NUNCHI_SCORECARD_PUBLISH` is `true`.

## Reproducible builds

Builds take their timestamps from the tagged commit (`SOURCE_DATE_EPOCH`), so building the same
commit again gives the same bytes:

- the server is built with `CGO_ENABLED=0 -trimpath -buildvcs=true` and an empty build id, and its
  tarball is written with sorted names, fixed owners and the commit time
  ([`.github/release/build-server.sh`](../.github/release/build-server.sh));
- `pnpm pack`, `uv build` and the extension packager write deterministic archives;
- SBOM serial numbers and timestamps are derived from the artifact and the commit;
- the tools are pinned: Node, Go and uv in the workflow's `env`, pnpm in `package.json`
  (`packageManager`), and hatchling with its requirements in
  [`.github/release/build-constraints.txt`](../.github/release/build-constraints.txt);
- release builds restore no caches, so nothing from an earlier run reaches a signed artifact.

Dependabot updates the pinned actions but not these tool versions, so they are bumped by hand. Before
tagging a release, move `NODE_VERSION`, `GO_VERSION` and `UV_VERSION` in the workflow to their
current patch releases (the Go standard library's security fixes reach the server binary only this
way) and regenerate the build constraints:

```sh
echo 'hatchling==<version>' > /tmp/hatchling.in
uv pip compile /tmp/hatchling.in --no-header --no-annotate --python-version 3.11
```

To check a release, check out its tag and run the same commands as the workflow job with the
same tool versions, then compare the hashes with `SHA256SUMS`.

## Verifying a release

With the files of a release and their `.sigstore.json` bundles in one directory:

```sh
sha256sum --check SHA256SUMS

# The signature of one file, made by this repository's release workflow for the push of its tag.
cosign verify-blob nunchi-server_0.1.0_linux_amd64.tar.gz \
  --bundle nunchi-server_0.1.0_linux_amd64.tar.gz.sigstore.json \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  --certificate-identity https://github.com/nunchi-dev/nunchi/.github/workflows/release.yml@refs/tags/server/v0.1.0 \
  --certificate-github-workflow-trigger push

# The SLSA build provenance of the same file, built from that tag.
gh attestation verify nunchi-server_0.1.0_linux_amd64.tar.gz \
  --repo nunchi-dev/nunchi --signer-workflow nunchi-dev/nunchi/.github/workflows/release.yml \
  --source-ref refs/tags/server/v0.1.0
```

npm packages published from the workflow also carry npm's own provenance statement
(`npm audit signatures`), and PyPI uploads carry PEP 740 attestations.

The provenance meets SLSA Build Level 2 (signed provenance from a hosted build service). Level 3
also needs the build to be isolated from the signing step and from other runs, which GitHub-hosted
runners with a reusable workflow can give; that is a later step.

## Turning publishing on

Each publishing job is off until its repository variable (Settings → Secrets and variables →
Actions → Variables) is `true`, and runs in a GitHub environment, so that the environment's
protection rules (required reviewers, tag patterns) can hold it for approval.

Create the environment and its rules (Settings → Environments) **before** turning its variable on:
a job that names an environment that does not exist makes GitHub create it with no rules, and the
job then runs without an approval.

| Job                  | Variable                   | Environment | Needs                                                                                                                                                                                   |
| -------------------- | -------------------------- | ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| draft GitHub release | `NUNCHI_RELEASE_DRAFT`     | `release`   | nothing else; it creates a **draft** release that a maintainer reads and publishes                                                                                                      |
| publish to npm       | `NUNCHI_PUBLISH_NPM`       | `npm`       | the `@nunchi` scope on npmjs.com, the package not `private`, and trusted publishing set up for this workflow and environment (or an `NPM_TOKEN` environment secret)                     |
| publish to PyPI      | `NUNCHI_PUBLISH_PYPI`      | `pypi`      | the `Private :: Do Not Upload` classifier removed, and the `nunchi-analysis` project on pypi.org with a trusted publisher for this repository, `release.yml` and the `pypi` environment |
| Scorecard publishing | `NUNCHI_SCORECARD_PUBLISH` | —           | nothing else; the score becomes public on the OpenSSF API and its badge                                                                                                                 |

Store submission of the browser extension stays manual: download the zips from the
`release-signed` artifact (or the draft release) and upload them in the Chrome Web Store, Edge
Add-ons and addons.mozilla.org dashboards, with the source archive that addons.mozilla.org asks for.

## Open decisions

These are the maintainer's to make before the first release; the workflow does not assume them.

1. **Version numbers**: the first version of each component, and removing `"private": true` from
   the npm packages and the `Private :: Do Not Upload` classifier from the Python package that are
   to be published.
2. **Tags** for `css-probes` and the extension (proposed above), and whether to adopt
   release-please as CONTRIBUTING.md plans or keep tagging by hand.
3. **Registry names**: owning the `@nunchi` npm scope and the `nunchi-analysis` PyPI name, and
   setting up trusted publishing for both.
4. **Environments and tags**: creating `release`, `npm` and `pypi` with required reviewers and a
   tag rule that matches the tags above, and a tag ruleset so that only maintainers can create or
   move release tags.
5. **Secrets**: an `NPM_TOKEN` only if npm trusted publishing is not used; nothing else is needed.
6. **Server platforms**: the workflow builds Linux amd64 and arm64; macOS and Windows binaries
   compile too and can be added to the matrix.
7. **Scorecard**: publishing the score, and a read-only token (`repo_token`) if the branch
   protection check should see the rules.
8. **Signal registry version**: how `registryVersion` relates to the component versions (remaining
   feature 28).
9. **Store listings**: the store settings and accounts for the extension (remaining feature 26).
