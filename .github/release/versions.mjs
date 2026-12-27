#!/usr/bin/env node
// Works out what the release workflow builds from the git ref it runs for, and checks that a release
// tag names the version its component's manifest holds (docs/releasing.md).
//
//   node .github/release/versions.mjs --event push --ref refs/tags/sdk-v0.1.0 --sha <commit> \
//     --on-main true [--github-output <file>]
//
// A release tag, pushed, builds one component; its commit must be on main (--on-main true). Any
// other run (a branch, a pull request, a schedule, a manual run, even one on a tag) is a dry run that
// builds every component with the versions in their manifests and publishes nothing.
import { appendFileSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

// SemVer 2.0.0 (https://semver.org/#is-there-a-suggested-regular-expression-regex-to-check-a-semver-string).
const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;
// A normalized PEP 440 public version, the form that `uv build` writes into file names.
const PEP440 =
  /^(0|[1-9]\d*)(\.(0|[1-9]\d*))*((a|b|rc)(0|[1-9]\d*))?(\.post(0|[1-9]\d*))?(\.dev(0|[1-9]\d*))?$/;
// Browser extension manifests take one to four dot-separated integers of at most 9 digits each.
const EXTENSION = /^(0|[1-9]\d{0,8})(\.(0|[1-9]\d{0,8})){0,3}$/;

/**
 * The components the workflow releases. A component's tag is its prefix and its version; the
 * prefixes of sdk, server and analysis are those of CONTRIBUTING.md, the others are proposed there.
 */
export const COMPONENTS = {
  sdk: { prefix: 'sdk-v', kind: 'npm', dir: 'packages/sdk', format: SEMVER },
  'css-probes': { prefix: 'css-probes-v', kind: 'npm', dir: 'packages/css-probes', format: SEMVER },
  // Go requires the directory prefix in the module's tags (server/v1.2.3).
  server: { prefix: 'server/v', kind: 'go', dir: 'server', format: SEMVER },
  analysis: { prefix: 'analysis-v', kind: 'python', dir: 'analysis', format: PEP440 },
  extension: {
    prefix: 'extension-v',
    kind: 'extension',
    dir: 'packages/extension',
    format: EXTENSION,
  },
};

/** The version a component's manifest holds; the Go module has none, its version is its tag. */
export function manifestVersion(name, read = (path) => readFileSync(join(ROOT, path), 'utf8')) {
  const { kind, dir } = COMPONENTS[name];
  if (kind === 'npm' || kind === 'extension') {
    return JSON.parse(read(`${dir}/package.json`)).version;
  }
  if (kind === 'python') {
    // The [project] table's version; pyproject.toml is read without a TOML parser, so the line
    // must stay a plain `version = "…"` there.
    const text = read(`${dir}/pyproject.toml`);
    const project = text.split(/^\[/m).find((section) => section.startsWith('project]'));
    const match = project?.match(/^version\s*=\s*"([^"]+)"\s*$/m);
    if (!match) throw new Error(`${dir}/pyproject.toml has no version in its [project] table`);
    return match[1];
  }
  return undefined;
}

/**
 * What to build for a run: one component for a pushed release tag, every component otherwise. Throws
 * for a pushed tag that is no release tag, one whose version is not the manifest's, or one whose
 * commit is not on main (onMain, which the workflow works out with git).
 */
export function plan({ event, ref, sha, onMain = false, read }) {
  const short = (sha ?? '').slice(0, 12) || 'unknown';
  // Only a tag push releases: a manual run on a tag is a dry run, like every other manual run.
  const tag =
    event === 'push' && ref?.startsWith('refs/tags/') ? ref.slice('refs/tags/'.length) : undefined;
  let release;
  if (tag !== undefined) {
    const entry = Object.entries(COMPONENTS).find(([, c]) => tag.startsWith(c.prefix));
    if (!entry) {
      throw new Error(
        `tag ${tag} names no component; release tags are ${Object.values(COMPONENTS)
          .map((c) => `${c.prefix}<version>`)
          .join(', ')}`,
      );
    }
    const [name, component] = entry;
    const version = tag.slice(component.prefix.length);
    if (!component.format.test(version)) {
      throw new Error(`tag ${tag}: ${version} is not a valid ${component.kind} version`);
    }
    const inManifest = manifestVersion(name, read);
    if (inManifest !== undefined && inManifest !== version) {
      throw new Error(
        `tag ${tag} names ${version}, but ${component.dir} holds ${inManifest}; bump the manifest first`,
      );
    }
    // A tag on a commit that was never merged would get this workflow's signature all the same.
    if (!onMain) {
      throw new Error(`tag ${tag} is on a commit that main does not contain; tag a commit of main`);
    }
    release = { name, version };
  }

  const build = (name) => release === undefined || release.name === name;
  const versionOf = (name) =>
    release?.name === name ? release.version : (manifestVersion(name, read) ?? '0.0.0');
  const npm = ['sdk', 'css-probes'].filter(build).map((name) => ({
    component: name,
    dir: COMPONENTS[name].dir,
    version: versionOf(name),
  }));
  return {
    release: release !== undefined,
    tag: tag ?? '',
    component: release?.name ?? '',
    version: release?.version ?? '',
    // Reported by `nunchi-server -version`; a dry run marks its build with the commit.
    serverVersion: build('server') && release ? release.version : `0.0.0-dev+${short}`,
    npm,
    go: build('server'),
    python: build('analysis'),
    pythonVersion: versionOf('analysis'),
    extension: build('extension'),
    extensionVersion: versionOf('extension'),
  };
}

function args(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 2) {
    if (!argv[i].startsWith('--')) throw new Error(`unexpected argument ${argv[i]}`);
    out[argv[i].slice(2)] = argv[i + 1];
  }
  return out;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    const options = args(process.argv.slice(2));
    const result = plan({
      event: options.event,
      ref: options.ref,
      sha: options.sha,
      onMain: options['on-main'] === 'true',
    });
    const lines = Object.entries(result).map(
      ([key, value]) => `${key}=${typeof value === 'string' ? value : JSON.stringify(value)}`,
    );
    if (options['github-output']) appendFileSync(options['github-output'], `${lines.join('\n')}\n`);
    console.log(lines.join('\n'));
  } catch (error) {
    console.error(`::error::${error.message}`);
    process.exit(1);
  }
}
