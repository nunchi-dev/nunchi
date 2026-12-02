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

/** Re-collection defaults by stability class (docs/specs/dedup.md). */
export const REFRESH_DEFAULTS = Object.freeze({
  S: Object.freeze({ everySession: false, ttlDays: 30, onEnvChange: true }),
  M: Object.freeze({ everySession: false, ttlDays: 7, onEnvChange: true }),
  V: Object.freeze({ everySession: true, ttlDays: null, onEnvChange: false }),
});

const EVERY_SESSION = Object.freeze({ everySession: true, ttlDays: null, onEnvChange: false });

/** True for signals observed passively by the server (network capture, CSS-only probes). */
export function isPassive(signal) {
  return (signal.contexts ?? []).every((c) => c === 'server' || c === 'css');
}

/**
 * Effective re-collection policy of a signal: the declared `refresh` or the stability default.
 * Passive signals are captured whenever traffic arrives, so they count as every session.
 */
export function effectiveRefresh(signal) {
  if (isPassive(signal)) return { ...EVERY_SESSION };
  const declared = signal.refresh;
  if (!declared) return { ...REFRESH_DEFAULTS[signal.stability] };
  if (declared.everySession === true) return { ...EVERY_SESSION };
  return {
    everySession: false,
    ttlDays: declared.ttlDays,
    onEnvChange: declared.onEnvChange ?? true,
  };
}

/** Whether CI keeps golden fixtures for the signal (implied for the emulator class). */
export function effectiveGoldenFixture(signal) {
  return signal.repro === 'emulator' || signal.goldenFixture === true;
}

/** Every catalog reference the registry must cover, e.g. N1..N9, B1..B12. */
export function expectedCatalogRefs() {
  const refs = [];
  for (const [prefix, count] of Object.entries(CATALOG)) {
    for (let i = 1; i <= count; i++) refs.push(`${prefix}${i}`);
  }
  return refs;
}
