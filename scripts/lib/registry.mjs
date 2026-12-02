// Shared helpers for the registry tooling (validation and code generation).
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

/** Absolute path of the repository root. */
export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** Number of catalog items per catalog prefix (plan, section 4). */
export const CATALOG = Object.freeze({
  N: 9,
  B: 12,
  C: 6,
  R: 9,
  A: 9,
  M: 6,
  J: 8,
  H: 6,
  S: 4,
  E: 6,
  K: 5,
});

/** Category every catalog prefix must map to. */
export const CATEGORY_BY_PREFIX = Object.freeze({
  N: 'network',
  B: 'env',
  C: 'css',
  R: 'render',
  A: 'audio',
  M: 'media',
  J: 'engine',
  H: 'hardware',
  S: 'storage',
  E: 'ext',
  K: 'behavior',
});

export function readText(relativePath) {
  return readFileSync(join(ROOT, relativePath), 'utf8');
}

export function readJson(relativePath) {
  return JSON.parse(readText(relativePath));
}

export function readYaml(relativePath) {
  return parse(readText(relativePath));
}

export function loadRegistry() {
  return readYaml('registry/signals.yaml');
}

export function loadRegistrySchema() {
  return readJson('registry/signals.schema.json');
}

/** Every catalog reference the registry must cover, e.g. N1..N9, B1..B12. */
export function expectedCatalogRefs() {
  const refs = [];
  for (const [prefix, count] of Object.entries(CATALOG)) {
    for (let i = 1; i <= count; i++) refs.push(`${prefix}${i}`);
  }
  return refs;
}
