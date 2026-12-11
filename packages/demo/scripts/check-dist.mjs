// Fails the build when the output could load anything from another origin: third-party scripts,
// styles, fonts, frames or images, or a known analytics or CDN host. Runs after `vite build`.

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const dist = fileURLToPath(new URL('../dist/', import.meta.url));

/** Hosts that must never appear in the shipped code, even as strings. */
const FORBIDDEN_HOSTS = [
  'google-analytics.com',
  'googletagmanager.com',
  'doubleclick.net',
  'fonts.googleapis.com',
  'fonts.gstatic.com',
  'cdn.jsdelivr.net',
  'unpkg.com',
  'cdnjs.cloudflare.com',
  'static.cloudflareinsights.com',
  'plausible.io',
  'cdn.segment.com',
  'mixpanel.com',
  'hotjar.com',
  'sentry.io',
  'fpjs.io',
  'fpcdn.io',
];

function files(dir) {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : [path];
  });
}

const external = (url) => /^(https?:)?\/\//i.test(url.trim());
const problems = [];
const report = (file, message) => problems.push(`${relative(dist, file)}: ${message}`);

for (const file of files(dist)) {
  if (!/\.(html|css|js)$/.test(file)) continue;
  const text = readFileSync(file, 'utf8');
  for (const host of FORBIDDEN_HOSTS) {
    if (text.includes(host)) report(file, `references ${host}`);
  }
  if (file.endsWith('.html')) {
    // Resource-loading elements only; <a href> links and Open Graph metadata load nothing.
    const tags = /<(script|link|img|iframe|source|video|audio|embed|object)\b[^>]*>/gi;
    for (const [tag, name] of text.matchAll(tags)) {
      for (const [, attr, value] of tag.matchAll(/\s(src|href|data|srcset)\s*=\s*"([^"]*)"/gi)) {
        if (name.toLowerCase() === 'link' && /rel="(canonical|alternate)"/i.test(tag)) continue;
        if (external(value)) report(file, `<${name} ${attr}="${value}"> loads from another origin`);
      }
    }
    if (/<script(?![^>]*\bsrc=)[^>]*>\s*\S/i.test(text)) report(file, 'contains an inline script');
    if (!/http-equiv="Content-Security-Policy"/.test(text)) report(file, 'has no CSP meta tag');
  }
  if (file.endsWith('.js') && /data:(text|application)\/javascript/.test(text))
    // A bundler inlines a worker's script so; the content security policy does not run it.
    report(file, 'holds a script as a data: URL');
  if (file.endsWith('.css')) {
    for (const [, url] of text.matchAll(/url\(\s*['"]?([^'")]+)/gi)) {
      if (external(url)) report(file, `url(${url}) loads from another origin`);
    }
    if (/@import\s+(url\()?\s*['"]?(https?:)?\/\//i.test(text))
      report(file, 'imports a remote stylesheet');
  }
}

if (problems.length > 0) {
  console.error(`check-dist: ${problems.length} problem(s)\n${problems.join('\n')}`);
  process.exit(1);
}
console.log('check-dist: no third-party resources in dist/');
