import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { readConfig } from '../src/config.js';
import { contentSecurityPolicy } from '../src/csp.js';

// The demo loads nothing from other origins. Absolute URLs in the source are allowed only when they
// are plain links or identifiers, each listed here with its reason; the CSP and the post-build
// check in scripts/check-dist.mjs enforce the same at runtime and on the built output.

const root = fileURLToPath(new URL('..', import.meta.url));

const ALLOWED: Readonly<Record<string, string>> = {
  'http://www.w3.org/2000/svg': 'SVG namespace',
  'https://github.com/nunchi-dev/nunchi/tree/main/server': 'link to the server code (default)',
  'https://ritter.vg/blog-webaudio_alibaba.html': 'link to a published analysis',
  'https://blog.laserphile.com/2026/08/aliexpress-webpage-keeping-multipoint.html':
    'link to a published analysis',
  'https://demo.example': 'example page origin in the sample payload',
  'https://github.com/FoxIO-LLC/ja4': 'adapter source in the sample data (link)',
  'https://github.com/salesforce/ja3': 'adapter source in the sample data (link)',
  'https://github.com/pagpeter/TrackMe': 'adapter source in the sample data (link)',
  'https://lcamtuf.coredump.cx/p0f3/': 'adapter source in the sample data (link)',
  'https://fingerprinting.study/appendix.html': 'adapter source in the sample data (link)',
  'https://www.sysnet.ucsd.edu/~voelker/pubs/server-fp-www26.pdf':
    'adapter source in the sample data (link)',
  'https://collect.example/api': 'example API base in a doc comment',
  'https://page.invalid/':
    'placeholder page origin that API bases are resolved against; .invalid never resolves',
  'https://*.r.': 'CSP source pattern of the resolver probe hosts, in a doc comment',
  'https://*.r.${config.probeZone}':
    'CSP source pattern of the resolver probe hosts below the configured zone',
};

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.(ts|css|html)$/.test(name) ? [path] : [];
  });
}

describe('third-party resources', () => {
  it('appear in the source only as allow-listed links or identifiers', () => {
    const found: string[] = [];
    for (const file of [join(root, 'index.html'), ...sourceFiles(join(root, 'src'))]) {
      for (const [url] of readFileSync(file, 'utf8').matchAll(/https?:\/\/[^\s'"`)<>]+/g)) {
        if (!(url in ALLOWED)) found.push(`${relative(root, file)}: ${url}`);
      }
    }
    expect(found).toEqual([]);
  });

  it('are blocked by the content security policy (details in csp.test.ts)', () => {
    const policy = contentSecurityPolicy(readConfig({}));
    expect(policy).toContain("script-src 'self'");
    expect(policy).toContain("style-src 'self'");
    expect(policy).toContain("font-src 'self'");
    expect(policy).not.toMatch(/unsafe-inline|unsafe-eval|\*|https?:/);
  });

  it('are not referenced by the share pages and card', () => {
    const files = ['src/share/page.ts', 'src/share/card.ts', 'index.html'].map((f) =>
      readFileSync(join(root, f), 'utf8'),
    );
    for (const text of files) expect(text).not.toMatch(/<script[^>]+src=["']https?:/i);
  });
});
