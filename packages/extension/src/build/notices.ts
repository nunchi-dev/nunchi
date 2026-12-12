/**
 * Third-party notices for the builds. Bundling strips the licence comments of the libraries it
 * inlines (`comments: { legal: false }` keeps the scripts small), so each build carries a
 * THIRD_PARTY_NOTICES.txt instead, made from the packages that the bundler actually put in it.
 * A bundled package without a licence file stops the build rather than shipping without a notice.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, sep } from 'node:path';

export interface BundledPackage {
  name: string;
  version: string;
  license: string;
  homepage: string | undefined;
  licenseText: string;
}

/** Data inside a bundled package that is under its own licence. */
const EMBEDDED_DATA: Record<string, string> = {
  tldts: [
    'tldts embeds data derived from the Public Suffix List (https://publicsuffix.org/),',
    'which is made available under the Mozilla Public License 2.0',
    '(https://mozilla.org/MPL/2.0/). The source form of the list is at',
    'https://github.com/publicsuffix/list.',
  ].join('\n'),
};

const LICENSE_FILE = /^(licen[cs]e|copying)(\.(md|txt))?$/i;

/** The package directory of a bundled module, or undefined for the extension's own code. */
export function packageRoot(moduleId: string): string | undefined {
  const marker = `${sep}node_modules${sep}`;
  const at = moduleId.lastIndexOf(marker);
  if (at < 0) return undefined;
  const rest = moduleId.slice(at + marker.length).split(sep);
  const depth = rest[0]?.startsWith('@') ? 2 : 1;
  if (rest.length <= depth) return undefined;
  return moduleId.slice(0, at + marker.length) + rest.slice(0, depth).join(sep);
}

function readPackage(root: string): BundledPackage {
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
    name?: string;
    version?: string;
    license?: string;
    homepage?: string;
  };
  const licenseFile = readdirSync(root).find((file) => LICENSE_FILE.test(file));
  if (!manifest.name || !manifest.version || !licenseFile) {
    throw new Error(`bundled package at ${root} has no name, version or licence file`);
  }
  return {
    name: manifest.name,
    version: manifest.version,
    license: manifest.license ?? 'see the licence text',
    homepage: manifest.homepage,
    licenseText: readFileSync(join(root, licenseFile), 'utf8').trim(),
  };
}

/** Every package the given modules come from, sorted by name. */
export function bundledPackages(moduleIds: Iterable<string>): BundledPackage[] {
  const roots = new Set<string>();
  for (const id of moduleIds) {
    const root = packageRoot(id.replace(/\?.*$/, ''));
    if (root && existsSync(join(root, 'package.json'))) roots.add(root);
  }
  const byName = new Map<string, BundledPackage>();
  for (const root of roots) {
    const pkg = readPackage(root);
    byName.set(`${pkg.name}@${pkg.version}`, pkg);
  }
  return [...byName.values()].sort((a, b) =>
    a.name === b.name ? (a.version < b.version ? -1 : 1) : a.name < b.name ? -1 : 1,
  );
}

const RULE = '-'.repeat(72);

export function renderNotices(packages: readonly BundledPackage[]): string {
  const lines = [
    'Third-party software in the Nunchi browser extension',
    '',
    'The extension is licensed under the Apache License 2.0 (LICENSE.txt; attribution notices in',
    'NOTICE.txt). Its scripts include the following third-party software.',
  ];
  if (packages.length === 0) lines.push('', 'None.');
  for (const pkg of packages) {
    lines.push('', RULE, `${pkg.name} ${pkg.version} (${pkg.license})`);
    if (pkg.homepage) lines.push(pkg.homepage);
    lines.push('', pkg.licenseText);
    const data = EMBEDDED_DATA[pkg.name];
    if (data) lines.push('', data);
  }
  return `${lines.join('\n')}\n`;
}
