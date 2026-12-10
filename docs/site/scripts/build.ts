/** Builds the documentation site into docs/site/dist. */

import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSite } from '../src/site.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'dist');

const files = await buildSite(root);
await rm(out, { recursive: true, force: true });
for (const [path, content] of files) {
  const target = join(out, path);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, content);
}
console.log(`built ${files.size} files → ${out}`);
