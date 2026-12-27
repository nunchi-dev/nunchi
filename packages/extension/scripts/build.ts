/**
 * Builds the unpacked extension for each target into dist/<target>:
 *
 *   node scripts/build.ts            # chrome (also loads in Edge) and firefox
 *   node scripts/build.ts chrome     # one target
 *
 * Every script is bundled as a classic script (IIFE): content scripts cannot be modules, and a
 * classic background script works in both Chromium service workers and Firefox event pages.
 * Each build carries the project's LICENSE and NOTICE and the licences of the libraries bundled
 * into it (THIRD_PARTY_NOTICES.txt); dist/<target>.bundled.json lists the same libraries for the
 * release SBOM.
 */

import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'rolldown';
import { renderIconPng } from '../src/build/icons.ts';
import {
  buildManifest,
  ICON_SIZES,
  MINIMUM_VERSIONS,
  TARGETS,
  type Target,
} from '../src/build/manifest.ts';
import { bundledPackages, renderNotices } from '../src/build/notices.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = join(root, '..', '..');

const ENTRIES: Record<string, string> = {
  'main-world': 'src/main-world/entry-extension.ts',
  relay: 'src/extension/relay.ts',
  background: 'src/extension/background.ts',
  popup: 'src/extension/ui/popup.ts',
  options: 'src/extension/ui/options.ts',
};

async function buildTarget(target: Target, version: string): Promise<void> {
  const out = join(root, 'dist', target);
  await rm(out, { recursive: true, force: true });
  await mkdir(join(out, 'icons'), { recursive: true });
  const modules = new Set<string>();
  for (const [name, entry] of Object.entries(ENTRIES)) {
    const result = await build({
      input: join(root, entry),
      // The bundles name each module by its path from here, so the output does not depend on the
      // directory the build is started from.
      cwd: root,
      platform: 'browser',
      logLevel: 'warn',
      transform: {
        target:
          target === 'chrome'
            ? `chrome${MINIMUM_VERSIONS.chrome}`
            : `firefox${MINIMUM_VERSIONS.firefox.split('.')[0]}`,
      },
      output: { file: join(out, `${name}.js`), format: 'iife', comments: { legal: false } },
    });
    for (const chunk of result.output) {
      if (chunk.type === 'chunk') for (const id of Object.keys(chunk.modules)) modules.add(id);
    }
  }
  await cp(join(root, 'static'), out, { recursive: true });
  await cp(join(repoRoot, 'LICENSE'), join(out, 'LICENSE.txt'));
  await cp(join(repoRoot, 'NOTICE'), join(out, 'NOTICE.txt'));
  const packages = bundledPackages(modules);
  await writeFile(join(out, 'THIRD_PARTY_NOTICES.txt'), renderNotices(packages));
  // Beside the build, not in it: the release workflow's SBOM lists these (.github/release/sbom.mjs).
  const listed = packages.map(({ name, version, license, homepage }) => ({
    name,
    version,
    license,
    homepage,
  }));
  await writeFile(
    join(root, 'dist', `${target}.bundled.json`),
    `${JSON.stringify(listed, null, 2)}\n`,
  );
  const manifest = buildManifest(target, version);
  await writeFile(join(out, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  for (const size of ICON_SIZES) {
    await writeFile(join(out, 'icons', `icon-${size}.png`), renderIconPng(size));
  }
  console.log(`built ${target} → ${out}`);
}

const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')) as { version: string };
const requested = process.argv.slice(2) as Target[];
for (const target of requested.length > 0 ? requested : TARGETS) {
  if (!TARGETS.includes(target)) throw new Error(`unknown target ${target}`);
  await buildTarget(target, pkg.version);
}
