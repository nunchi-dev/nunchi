/**
 * Builds the extension and packages it for the stores into dist/store:
 *
 *   node scripts/package.ts                # needs a clean checkout of the packaged files
 *   node scripts/package.ts --allow-dirty  # also with uncommitted changes (not for upload)
 *
 * Outside a git checkout of the repository (in an unpacked source package, say) there is nothing to
 * take a source package from, so only the uploads and the images are written.
 *
 * - nunchi-extension-<version>-chrome.zip: the Chrome Web Store and Edge Add-ons upload.
 * - nunchi-extension-<version>-firefox.zip: the addons.mozilla.org upload.
 * - nunchi-extension-<version>-source.zip: the source code that addons.mozilla.org asks for with a
 *   bundled add-on. It holds the committed files the build reads (the extension package and the
 *   workspace files that pnpm needs), BUILD.md with the steps (store/SOURCE_BUILD.md) and the
 *   commit it was taken from. Uncommitted changes are not in it, which is why a dirty checkout
 *   stops the script: the uploads would not match the source.
 * - assets/: the store images that can be drawn (icon-128.png with the margin the Chrome Web Store
 *   asks for, logo-300.png for Edge Add-ons). Screenshots and promotional tiles are made by hand.
 *
 * The archives are deterministic (src/build/zip.ts), so a rebuild from the source package gives
 * byte-identical uploads. The script prints the SHA-256 of each file.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderIconPng } from '../src/build/icons.ts';
import { TARGETS } from '../src/build/manifest.ts';
import { createZip, type ZipEntry } from '../src/build/zip.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = join(root, '..', '..');
const out = join(root, 'dist', 'store');

/** What `pnpm install --frozen-lockfile` and the build read, relative to the repository root. */
const SOURCE_PATHS = [
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'tsconfig.base.json',
  'LICENSE',
  'NOTICE',
  'packages/extension',
];

async function filesUnder(dir: string): Promise<ZipEntry[]> {
  const entries: ZipEntry[] = [];
  for (const item of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!item.isFile()) continue;
    const path = join(item.parentPath, item.name);
    entries.push({ name: relative(dir, path).split(sep).join('/'), data: await readFile(path) });
  }
  return entries;
}

/** Room for any one file or listing from git (the default of 1 MiB would stop at a larger file). */
const MAX_GIT_OUTPUT = 256 * 1024 * 1024;

function git(...args: string[]): string {
  return execFileSync('git', args, {
    cwd: repoRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: MAX_GIT_OUTPUT,
  });
}

/** Whether the repository root is the top of a git checkout (not a folder inside another one). */
function inCheckout(): boolean {
  try {
    return realpathSync(git('rev-parse', '--show-toplevel').trim()) === realpathSync(repoRoot);
  } catch {
    return false;
  }
}

async function sourceEntries(allowDirty: boolean): Promise<ZipEntry[]> {
  const dirty = git('status', '--porcelain', '--', ...SOURCE_PATHS).trim();
  if (dirty !== '' && !allowDirty) {
    throw new Error(
      `uncommitted changes in the packaged files; commit them, or pass --allow-dirty for a package that is not for upload:\n${dirty}`,
    );
  }
  const commit = git('rev-parse', 'HEAD').trim();
  const paths = git('ls-files', '-z', '--', ...SOURCE_PATHS)
    .split('\0')
    .filter((path) => path !== '');
  const entries: ZipEntry[] = [];
  for (const path of paths) {
    // The committed content, so that the package is the commit even in a dirty checkout.
    const data = execFileSync('git', ['show', `HEAD:${path}`], {
      cwd: repoRoot,
      maxBuffer: MAX_GIT_OUTPUT,
    });
    entries.push({ name: path, data });
  }
  const steps = await readFile(join(root, 'store', 'SOURCE_BUILD.md'));
  entries.push({ name: 'BUILD.md', data: steps });
  entries.push({ name: 'SOURCE_COMMIT', data: new TextEncoder().encode(`${commit}\n`) });
  return entries;
}

const allowDirty = process.argv.includes('--allow-dirty');
const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')) as { version: string };

// Check the checkout first: a dirty one should fail before the build takes its time.
const source = inCheckout() ? await sourceEntries(allowDirty) : undefined;
execFileSync(process.execPath, [join(root, 'scripts', 'build.ts')], { stdio: 'inherit' });

await rm(out, { recursive: true, force: true });
await mkdir(join(out, 'assets'), { recursive: true });
const written: Record<string, Uint8Array> = {};
for (const target of TARGETS) {
  written[`nunchi-extension-${pkg.version}-${target}.zip`] = createZip(
    await filesUnder(join(root, 'dist', target)),
  );
}
if (source) written[`nunchi-extension-${pkg.version}-source.zip`] = createZip(source);
written['assets/icon-128.png'] = renderIconPng(128, 16 / 128);
written['assets/logo-300.png'] = renderIconPng(300);

for (const [name, data] of Object.entries(written)) {
  await writeFile(join(out, name), data);
  const sha256 = createHash('sha256').update(data).digest('hex');
  console.log(`${sha256}  dist/store/${name}`);
}
if (!source) console.log('(not a git checkout: no source package)');
else if (allowDirty) console.log('(--allow-dirty: the source package holds the last commit only)');
