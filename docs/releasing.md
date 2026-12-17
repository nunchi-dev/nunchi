# Releasing

The release workflow ([`.github/workflows/release.yml`](../.github/workflows/release.yml)) builds
every published component from a tag, describes it with a CycloneDX SBOM, signs it with Sigstore
and attests its SLSA build provenance. It publishes nothing until a maintainer turns publishing on
(see [Turning publishing on](#turning-publishing-on)); until then a release tag produces signed
artifacts in the workflow run and nothing else.

Status: **prepared, not in use.** No component has been released, every package manifest is still
marked `private`, and the decisions listed under [Open decisions](#open-decisions) come first.

## Components and tags

A tag names one component and the version its manifest holds. The workflow refuses a tag whose
version differs from the manifest, so bump the manifest in a pull request first, then tag the
merged commit on `main`.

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
   extension.
3. **collect** validates every SBOM against the CycloneDX 1.6 schema, writes `SHA256SUMS` and
   uploads everything as the `release-dist` workflow artifact.
4. **sign and attest** (release tags, or a manual run with _sign_) writes one SLSA v1 build
   provenance attestation for all files (GitHub artifact attestations) and a Sigstore bundle,
   `<file>.sigstore.json`, for each file, signed by cosign without keys under this workflow's
   identity. The provenance bundle is also saved as `provenance.intoto.sigstore.json`. The result is
   the `release-signed` workflow artifact.

A pull request that changes the workflow or its scripts, and a manual run, are **dry runs**: they
build every component with the versions in their manifests (the server as
`0.0.0-dev+<commit>`), run steps 1 to 3 and publish nothing. A dry run signs only when it is started
by hand with _sign_ ticked, because signing writes public entries to the Sigstore transparency log.

The Scorecard workflow ([`.github/workflows/scorecard.yml`](../.github/workflows/scorecard.yml))
runs the OpenSSF Scorecard checks on pushes to `main` and weekly, and uploads the findings to the
repository's code scanning alerts. It publishes the score to the OpenSSF API only when
`NUNCHI_SCORECARD_PUBLISH` is `true`.

## Reproducible builds

Builds take their timestamps from the tagged commit (`SOURCE_DATE_EPOCH`), so building the same
commit again gives the same bytes:

- the server is built with `CGO_ENABLED=0 -trimpath -buildvcs=true` and an empty build id, and its
  tarball is written with sorted names, fixed owners and the commit time
  ([`.github/release/build-server.sh`](../.github/release/build-server.sh));
- `pnpm pack`, `uv build` and the extension packager write deterministic archives;
- SBOM serial numbers and timestamps are derived from the artifact and the commit.

To check a release, check out its tag and run the same commands as the workflow job, then compare
the hashes with `SHA256SUMS`. Use the Go, Node and uv versions shown in the job log.

## Verifying a release

With the files of a release and their `.sigstore.json` bundles in one directory:

```sh
sha256sum --check SHA256SUMS

# The signature of one file, made by this repository's release workflow from a release tag.
cosign verify-blob nunchi-server_0.1.0_linux_amd64.tar.gz \
  --bundle nunchi-server_0.1.0_linux_amd64.tar.gz.sigstore.json \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  --certificate-identity-regexp '^https://github\.com/nunchi-dev/nunchi/\.github/workflows/release\.yml@refs/tags/'

# The SLSA build provenance of the same file.
gh attestation verify nunchi-server_0.1.0_linux_amd64.tar.gz \
  --repo nunchi-dev/nunchi --signer-workflow nunchi-dev/nunchi/.github/workflows/release.yml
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

| Job                  | Variable                   | Environment | Needs                                                                                                                                                               |
| -------------------- | -------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| draft GitHub release | `NUNCHI_RELEASE_DRAFT`     | `release`   | nothing else; it creates a **draft** release that a maintainer reads and publishes                                                                                  |
| publish to npm       | `NUNCHI_PUBLISH_NPM`       | `npm`       | the `@nunchi` scope on npmjs.com, the package not `private`, and trusted publishing set up for this workflow and environment (or an `NPM_TOKEN` environment secret) |
| publish to PyPI      | `NUNCHI_PUBLISH_PYPI`      | `pypi`      | the `nunchi-analysis` project on pypi.org with a trusted publisher for this repository, `release.yml` and the `pypi` environment                                    |
| Scorecard publishing | `NUNCHI_SCORECARD_PUBLISH` | —           | nothing else; the score becomes public on the OpenSSF API and its badge                                                                                             |

Store submission of the browser extension stays manual: download the zips from the
`release-signed` artifact (or the draft release) and upload them in the Chrome Web Store, Edge
Add-ons and addons.mozilla.org dashboards, with the source archive that addons.mozilla.org asks for.

## Open decisions

These are the maintainer's to make before the first release; the workflow does not assume them.

1. **Version numbers**: the first version of each component, and removing `"private": true` from
   the npm packages that are to be published.
2. **Tags** for `css-probes` and the extension (proposed above), and whether to adopt
   release-please as CONTRIBUTING.md plans or keep tagging by hand.
3. **Registry names**: owning the `@nunchi` npm scope and the `nunchi-analysis` PyPI name, and
   setting up trusted publishing for both.
4. **Environments**: creating `release`, `npm` and `pypi` with required reviewers and a tag rule
   that matches the tags above.
5. **Secrets**: an `NPM_TOKEN` only if npm trusted publishing is not used; nothing else is needed.
6. **Server platforms**: the workflow builds Linux amd64 and arm64; macOS and Windows binaries
   compile too and can be added to the matrix.
7. **Scorecard**: publishing the score, and a read-only token (`repo_token`) if the branch
   protection check should see the rules.
8. **Signal registry version**: how `registryVersion` relates to the component versions (remaining
   feature 28).
9. **Store listings**: the store settings and accounts for the extension (remaining feature 26).
