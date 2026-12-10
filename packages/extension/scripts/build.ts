/**
 * Builds the unpacked extension for each target into dist/<target>:
 *
 *   node scripts/build.ts            # chrome (also loads in Edge) and firefox
 *   node scripts/build.ts chrome     # one target
 *
 * Every script is bundled as a classic script (IIFE): content scripts cannot be modules, and a
 * classic background script works in both Chromium service workers and Firefox event pages.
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

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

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
  for (const [name, entry] of Object.entries(ENTRIES)) {
    await build({
      input: join(root, entry),
      platform: 'browser',
      logLevel: 'warn',
      transform: {
        target: target === 'chrome' ? `chrome${MINIMUM_VERSIONS.chrome}` : 'firefox128',
      },
      output: { file: join(out, `${name}.js`), format: 'iife', comments: { legal: false } },
    });
  }
  await cp(join(root, 'static'), out, { recursive: true });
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
