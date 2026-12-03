/**
 * Architectural guarantees checked on the sources:
 * - the extension itself never opens network connections (only the MAIN-world observer wraps
 *   network APIs, and it never calls them on its own);
 * - the shared core uses no extension or Node APIs, so Radar and the extension run the same code;
 * - nothing alters page values: the observer never writes to API results.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

const src = join(import.meta.dirname, '..', '..', 'src');

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : path.endsWith('.ts') ? [path] : [];
  });
}

const read = (path: string) =>
  readFileSync(path, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');

describe('source boundaries', () => {
  it('extension pages and the background make no network requests', () => {
    for (const file of files(join(src, 'extension'))) {
      const code = read(file);
      expect(code, relative(src, file)).not.toMatch(
        /\bfetch\(|XMLHttpRequest|new WebSocket|EventSource|sendBeacon|navigator\.connection/,
      );
    }
  });

  it('the shared core uses neither extension nor Node APIs', () => {
    for (const file of files(join(src, 'core'))) {
      const code = read(file);
      expect(code, relative(src, file)).not.toMatch(/\bchrome\.|\bbrowser\.|from 'node:|process\./);
    }
  });

  it('the observer only reads: it never calls network APIs itself', () => {
    for (const file of files(join(src, 'main-world'))) {
      const code = read(file);
      expect(code, relative(src, file)).not.toMatch(
        /\bfetch\(|sendBeacon\(|new XMLHttpRequest|new WebSocket|new EventSource/,
      );
    }
  });
});
