/**
 * The observer injected into every frame: the extension's MAIN-world instrumentation built with its
 * Radar transport (a Playwright binding). Bundled on demand from the extension sources, so the
 * crawler and the extension always run the same code; its SHA-256 goes into every run record.
 */

import { fileURLToPath } from 'node:url';
import { build } from 'rolldown';
import { sha256Hex } from './store.ts';

export interface ObserverScript {
  code: string;
  sha256: string;
}

let cached: Promise<ObserverScript> | undefined;

export function observerScript(): Promise<ObserverScript> {
  cached ??= bundle();
  return cached;
}

async function bundle(): Promise<ObserverScript> {
  const entry = fileURLToPath(import.meta.resolve('@nunchi/extension/observer-radar'));
  const output = await build({
    input: entry,
    platform: 'browser',
    write: false,
    logLevel: 'warn',
    output: { format: 'iife', comments: { legal: false } },
  });
  const chunk = output.output[0];
  // The sourceURL names the observer's stack frames so they are told apart from page code.
  const code = `${chunk.code}\n//# sourceURL=nunchi-observer.js\n`;
  return { code, sha256: sha256Hex(code) };
}
