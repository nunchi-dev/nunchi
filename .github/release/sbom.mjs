#!/usr/bin/env node
// Writes a CycloneDX 1.6 SBOM (JSON) for one release artifact, from what the artifact was built with:
//
//   sbom.mjs npm       <package.tgz>  --dir packages/sdk
//   sbom.mjs go        <archive>      --binary <nunchi-server> --version 0.1.0
//   sbom.mjs python    <wheel|sdist>  --dir analysis
//   sbom.mjs extension <archive.zip>  --bundled <target>.bundled.json --target chrome --version 0.1.0
//
// Common options: --out <file> (default: <artifact>.cdx.json), --commit <sha>. The time stamp is
// SOURCE_DATE_EPOCH when it is set, so a rebuild of a commit writes the same file.
//
// The components are what ends up in the artifact, not everything the build used: the production
// dependencies pnpm resolved for an npm package, the modules linked into a Go binary (from its build
// information), the runtime requirements uv locked for the Python package, and the packages the
// bundler put into the extension's scripts. Generic scanners see none of these inside an npm
// tarball, a wheel or a bundled extension, and list development tools from an sdist's lock file.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPOSITORY = 'https://github.com/nunchi-dev/nunchi';
const TOOL = { type: 'application', name: 'nunchi-release-sbom', version: '1' };

/** An npm package URL (purl), with the scope's @ encoded. */
export function npmPurl(name, version) {
  const encoded = name.startsWith('@') ? `%40${name.slice(1)}` : name;
  return `pkg:npm/${encoded}@${encodeURIComponent(version)}`;
}

export function golangPurl(path, version) {
  return `pkg:golang/${path}@${encodeURIComponent(version)}`;
}

/** PyPI names are normalized in purls: lowercase, runs of -_. become -. */
export function pypiPurl(name, version) {
  return `pkg:pypi/${name.toLowerCase().replace(/[-_.]+/g, '-')}@${encodeURIComponent(version)}`;
}

const SPDX_EXPRESSION = /^\(?[A-Za-z0-9.+-]+(\)? (AND|OR|WITH) \(?[A-Za-z0-9.+-]+\)?)*\)?$/;

/** A licence as CycloneDX takes it: an SPDX expression where it is one, a name otherwise. */
export function licenses(license) {
  if (!license) return undefined;
  if (SPDX_EXPRESSION.test(license)) return [{ expression: license }];
  return [{ license: { name: license } }];
}

/** A version 5 style UUID from the given parts, so that the same artifact gets the same serial. */
export function serialNumber(...parts) {
  const hex = createHash('sha256').update(parts.join('\0')).digest('hex');
  const variant = ((Number.parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  return `urn:uuid:${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}

export function timestamp(env = process.env) {
  const epoch = env.SOURCE_DATE_EPOCH;
  if (epoch === undefined || epoch === '') return new Date().toISOString().replace(/\.\d+Z$/, 'Z');
  if (!/^\d+$/.test(epoch))
    throw new Error(`SOURCE_DATE_EPOCH must be whole seconds, not ${epoch}`);
  return new Date(Number(epoch) * 1000).toISOString().replace(/\.\d+Z$/, 'Z');
}

/**
 * The SBOM document. `root` is the artifact's component, `components` what is in it (each with a
 * unique `bom-ref`), `edges` maps a bom-ref to the bom-refs it depends on.
 */
export function bom({ artifact, digest, root, components, edges, commit, time }) {
  const rootRef = root['bom-ref'];
  const properties = [{ name: 'nunchi:artifact', value: artifact }];
  if (commit) properties.push({ name: 'nunchi:commit', value: commit });
  const refs = new Set([rootRef, ...components.map((c) => c['bom-ref'])]);
  if (refs.size !== components.length + 1) throw new Error(`duplicate bom-ref in ${artifact}`);
  const dependencies = [...refs].map((ref) => {
    const dependsOn = [...new Set(edges.get(ref) ?? [])].filter((to) => refs.has(to)).sort();
    return dependsOn.length > 0 ? { ref, dependsOn } : { ref };
  });
  return {
    $schema: 'http://cyclonedx.org/schema/bom-1.6.schema.json',
    bomFormat: 'CycloneDX',
    specVersion: '1.6',
    serialNumber: serialNumber(artifact, digest),
    version: 1,
    metadata: {
      timestamp: time,
      tools: { components: [TOOL] },
      component: {
        ...root,
        hashes: [{ alg: 'SHA-256', content: digest }],
        externalReferences: [{ type: 'vcs', url: REPOSITORY }],
      },
      properties,
    },
    components: [...components].sort((a, b) => (a['bom-ref'] < b['bom-ref'] ? -1 : 1)),
    dependencies,
  };
}

function run(command, args, cwd) {
  return execFileSync(command, args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

// --- npm -----------------------------------------------------------------------------------------

/** Components and edges from the tree `pnpm list --prod --json --depth Infinity` prints. */
export function npmTree(listed, rootRef) {
  const components = new Map();
  const edges = new Map();
  const visit = (fromRef, deps) => {
    for (const [name, dep] of Object.entries(deps ?? {})) {
      // A workspace package is listed as link:…; its own manifest has the version it is published at.
      const manifest = dep.path ? readJson(join(dep.path, 'package.json')) : {};
      const version = /^(link|workspace|file):/.test(dep.version ?? '')
        ? manifest.version
        : dep.version;
      const ref = npmPurl(name, version);
      edges.set(fromRef, [...(edges.get(fromRef) ?? []), ref]);
      if (!components.has(ref)) {
        const component = { type: 'library', 'bom-ref': ref, name, version, purl: ref };
        const license = licenses(manifest.license);
        if (license) component.licenses = license;
        components.set(ref, component);
        visit(ref, dep.dependencies);
      }
    }
  };
  visit(rootRef, listed?.dependencies);
  return { components: [...components.values()], edges };
}

function npmSbom(options) {
  const dir = options.dir;
  const manifest = readJson(join(dir, 'package.json'));
  const ref = npmPurl(manifest.name, manifest.version);
  const root = {
    type: 'library',
    'bom-ref': ref,
    name: manifest.name,
    version: manifest.version,
    purl: ref,
    licenses: licenses(manifest.license),
  };
  const [listed] = JSON.parse(
    run('pnpm', ['list', '--prod', '--json', '--depth', 'Infinity'], dir),
  );
  return { root, ...npmTree(listed, ref) };
}

// --- Go ------------------------------------------------------------------------------------------

/** Components and edges from the build information of `go version -m -json <binary>`. */
export function goModules(info, rootRef) {
  const components = [];
  const edges = new Map([[rootRef, []]]);
  for (const dep of info.Deps ?? []) {
    // A replaced module is built from its replacement; the purl names what was compiled.
    const used = dep.Replace ?? dep;
    const ref = golangPurl(used.Path, used.Version);
    const component = {
      type: 'library',
      'bom-ref': ref,
      name: used.Path,
      version: used.Version,
      purl: ref,
    };
    const properties = [];
    if (used.Sum) properties.push({ name: 'nunchi:go:sum', value: used.Sum });
    if (dep.Replace)
      properties.push({ name: 'nunchi:go:replaces', value: `${dep.Path}@${dep.Version}` });
    if (properties.length > 0) component.properties = properties;
    components.push(component);
    edges.get(rootRef).push(ref);
  }
  // The standard library is compiled into the binary too, at the toolchain's version.
  const goVersion = info.GoVersion.replace(/^go/, '');
  const std = golangPurl('stdlib', goVersion);
  components.push({
    type: 'library',
    'bom-ref': std,
    name: 'stdlib',
    version: goVersion,
    purl: std,
  });
  edges.get(rootRef).push(std);
  return { components, edges };
}

function goSbom(options) {
  const info = JSON.parse(run('go', ['version', '-m', '-json', options.binary]));
  const version = options.version;
  const ref = golangPurl(info.Main.Path, `v${version}`);
  const settings = new Map((info.Settings ?? []).map(({ Key, Value }) => [Key, Value]));
  // Go leaves -ldflags out of the build information under -trimpath; the commit is in vcs.revision.
  const properties = ['GOOS', 'GOARCH', 'CGO_ENABLED', '-trimpath', 'vcs.revision', 'vcs.modified']
    .filter((key) => settings.has(key))
    .map((key) => ({ name: `nunchi:go:build:${key}`, value: settings.get(key) }));
  properties.push({ name: 'nunchi:go:toolchain', value: info.GoVersion });
  const root = {
    type: 'application',
    'bom-ref': ref,
    name: basename(info.Path),
    version,
    purl: ref,
    licenses: licenses('Apache-2.0'),
    properties,
  };
  return { root, ...goModules(info, ref) };
}

// --- Python --------------------------------------------------------------------------------------

/** Requirements from `uv export --format requirements.txt`: name==version with optional markers. */
export function pythonRequirements(text, rootRef) {
  const components = [];
  const edges = new Map([[rootRef, []]]);
  for (const raw of text.split('\n')) {
    const line = raw.replace(/#.*$/, '').trim();
    if (line === '' || line.startsWith('-')) continue;
    const match = line.match(
      /^([A-Za-z0-9][A-Za-z0-9._-]*)(\[[^\]]*\])?==([^\s;]+)\s*(;\s*(.+))?$/,
    );
    if (!match) throw new Error(`cannot read the requirement ${line}`);
    const [, name, , version, , marker] = match;
    const ref = pypiPurl(name, version);
    const component = { type: 'library', 'bom-ref': ref, name, version, purl: ref };
    if (marker) component.properties = [{ name: 'nunchi:python:marker', value: marker }];
    components.push(component);
    edges.get(rootRef).push(ref);
  }
  return { components, edges };
}

function pythonSbom(options) {
  const dir = options.dir;
  const text = readFileSync(join(dir, 'pyproject.toml'), 'utf8');
  const project = text.split(/^\[/m).find((section) => section.startsWith('project]')) ?? '';
  const name = project.match(/^name\s*=\s*"([^"]+)"/m)?.[1];
  const version = project.match(/^version\s*=\s*"([^"]+)"/m)?.[1];
  const license = project.match(/^license\s*=\s*"([^"]+)"/m)?.[1];
  if (!name || !version) throw new Error(`${dir}/pyproject.toml has no name or version`);
  const ref = pypiPurl(name, version);
  const root = {
    type: 'library',
    'bom-ref': ref,
    name,
    version,
    purl: ref,
    licenses: licenses(license),
  };
  const requirements = run(
    'uv',
    [
      'export',
      '--frozen',
      '--no-dev',
      '--no-emit-project',
      '--no-hashes',
      '--no-header',
      '--no-annotate',
      '--format',
      'requirements.txt',
    ],
    dir,
  );
  return { root, ...pythonRequirements(requirements, ref) };
}

// --- browser extension ---------------------------------------------------------------------------

/** The packages the extension build put into its scripts (dist/<target>.bundled.json). */
export function bundled(packages, rootRef) {
  const components = packages.map((pkg) => {
    const ref = npmPurl(pkg.name, pkg.version);
    const component = {
      type: 'library',
      'bom-ref': ref,
      name: pkg.name,
      version: pkg.version,
      purl: ref,
    };
    const license = licenses(pkg.license);
    if (license) component.licenses = license;
    if (pkg.homepage) component.externalReferences = [{ type: 'website', url: pkg.homepage }];
    return component;
  });
  return { components, edges: new Map([[rootRef, components.map((c) => c['bom-ref'])]]) };
}

function extensionSbom(options) {
  const ref = `nunchi-extension-${options.target}@${options.version}`;
  const root = {
    type: 'application',
    'bom-ref': ref,
    name: 'nunchi-extension',
    version: options.version,
    licenses: licenses('Apache-2.0'),
    properties: [{ name: 'nunchi:extension:target', value: options.target }],
  };
  return { root, ...bundled(readJson(options.bundled), ref) };
}

// -------------------------------------------------------------------------------------------------

const KINDS = { npm: npmSbom, go: goSbom, python: pythonSbom, extension: extensionSbom };
const REQUIRED = {
  npm: ['dir'],
  go: ['binary', 'version'],
  python: ['dir'],
  extension: ['bundled', 'target', 'version'],
};

function main(argv) {
  const [kind, artifact, ...rest] = argv;
  if (!KINDS[kind] || !artifact) {
    throw new Error('usage: sbom.mjs npm|go|python|extension <artifact> [--option value …]');
  }
  const options = {};
  for (let i = 0; i < rest.length; i += 2) {
    if (!rest[i].startsWith('--') || rest[i + 1] === undefined) {
      throw new Error(`unexpected argument ${rest[i]}`);
    }
    options[rest[i].slice(2)] = rest[i + 1];
  }
  for (const name of REQUIRED[kind]) {
    if (!options[name]) throw new Error(`${kind} needs --${name}`);
  }
  const { root, components, edges } = KINDS[kind](options);
  const document = bom({
    artifact: basename(artifact),
    digest: sha256(readFileSync(artifact)),
    root,
    components,
    edges,
    commit: options.commit,
    time: timestamp(),
  });
  const out = options.out ?? `${artifact}.cdx.json`;
  writeFileSync(out, `${JSON.stringify(document, null, 2)}\n`);
  console.log(`${out}: ${components.length} components`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(`::error::${error.message}`);
    process.exit(1);
  }
}
