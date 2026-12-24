/**
 * Radar command line (run with Node 22.18+ or 24, which execute TypeScript directly):
 *
 *   node src/cli.ts crawl --list top-1m.csv --top 100 [--allow-remote] [options]
 *   node src/cli.ts report <run directory>
 *   node src/cli.ts selftest [--sites 100] [--concurrency 8]
 */

import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { crawl } from './crawl.ts';
import { parseDenied, parseNat64Prefix } from './egress.ts';
import { MAX_PAGES } from './links.ts';
import { buildReport, type Report } from './report.ts';
import { runSelftest } from './selftest.ts';
import { RunStore, sha256Hex } from './store.ts';
import { toTargets } from './targets.ts';
import { parseSiteList, selectEntries } from './tranco.ts';
import { DEFAULT_VENDORS, validateVendorRules } from './vendors.ts';

const radarRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

const USAGE = `Usage:
  node src/cli.ts crawl --list <file> [options]
      --list <file>           site list, one "rank,domain" per line (Tranco format)
      --list-id <id>          list identifier to record, for example a Tranco list id
      --top <n>               number of sites (default 100)
      --offset <n>            skip the first n sites (default 0)
      --url-template <t>      URL per site (default "https://{domain}/")
      --out <dir>             run directory (default radar/runs/<timestamp>)
      --concurrency <n>       parallel visits (default 4)
      --timeout <ms>          navigation timeout (default 30000)
      --settle <ms>           wait after load and scroll (default 5000)
      --pages <n>             pages per site, the home page included (default 1, at most 10):
                              the home page's first links to other pages of the site, each
                              visited on its own after it, 1 s apart; each page fetches
                              robots.txt and the page twice, so a site takes about n times
                              as long
      --blocklist <file>      Adblock Plus list to compare scripts with (repeatable)
      --vendors <file>        extra vendor rules (JSON array), added to the built-in rules
      --allow-remote          allow targets on the public internet
      --ignore-robots         do not consult robots.txt
      --headful               show the browser
      --no-sandbox            run Chromium without its sandbox (only where it cannot start)
      --isolated              state that this machine is a disposable container or VM; public
                              crawls are refused without it
      --deny-address <ip>     an address or prefix never to connect to, besides this machine's
                              own (repeatable): the public addresses of the machine that runs
                              this container or VM and of the router
      --nat64-prefix <p>      a NAT64 prefix of this network's own (2001:db8:64::/96), besides
                              the well-known 64:ff9b::/96 (repeatable); Radar cannot find it
      --host-unreachable      state that a firewall drops traffic from this environment to the
                              host and the router; public crawls need this or --deny-address
  node src/cli.ts report <run directory>
  node src/cli.ts selftest [--sites 100] [--concurrency 8] [--settle 1500] [--out <dir>]
                           [--no-sandbox]`;

function timestamp(): string {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

function int(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) throw new Error(`--${name} must be a non-negative integer`);
  return n;
}

function pagesPerSite(value: string | undefined): number {
  const pages = int(value, 1, 'pages');
  if (pages < 1 || pages > MAX_PAGES) throw new Error(`--pages must be 1 to ${MAX_PAGES}`);
  return pages;
}

function addresses(values: readonly string[]): string[] {
  for (const value of values) {
    if (!parseDenied(value)) {
      throw new Error(
        `--deny-address takes an IP address or prefix (203.0.113.7, 2001:db8:1::/48), not "${value}"`,
      );
    }
  }
  return [...values];
}

function nat64Prefixes(values: readonly string[]): string[] {
  for (const value of values) {
    if (!parseNat64Prefix(value)) {
      throw new Error(
        `--nat64-prefix takes an IPv6 prefix of 32, 40, 48, 56, 64 or 96 bits (2001:db8:64::/96), not "${value}"`,
      );
    }
  }
  return [...values];
}

function printSummary(report: Report, dir: string): void {
  const s = report.summary;
  console.log(
    `\n${s.sites} sites, ${s.completed} visited, ${s.sitesWithFingerprinting} with fingerprinting, ` +
      `${s.firstPartyFingerprintingSites} served from the site itself.`,
  );
  console.log(
    `Techniques: ${Object.entries(s.techniques)
      .map(([t, n]) => `${t} ${n}`)
      .join(', ')}`,
  );
  console.log(`Report: ${join(dir, 'report.md')}`);
}

async function crawlCommand(args: string[]): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      list: { type: 'string' },
      'list-id': { type: 'string' },
      top: { type: 'string' },
      offset: { type: 'string' },
      'url-template': { type: 'string' },
      out: { type: 'string' },
      concurrency: { type: 'string' },
      timeout: { type: 'string' },
      settle: { type: 'string' },
      pages: { type: 'string' },
      blocklist: { type: 'string', multiple: true },
      vendors: { type: 'string' },
      'allow-remote': { type: 'boolean' },
      'ignore-robots': { type: 'boolean' },
      headful: { type: 'boolean' },
      'no-sandbox': { type: 'boolean' },
      isolated: { type: 'boolean' },
      'deny-address': { type: 'string', multiple: true },
      'nat64-prefix': { type: 'string', multiple: true },
      'host-unreachable': { type: 'boolean' },
    },
  });
  if (!values.list) throw new Error('--list is required');
  const text = await readFile(values.list, 'utf8');
  const entries = selectEntries(parseSiteList(text), {
    top: int(values.top, 100, 'top'),
    offset: int(values.offset, 0, 'offset'),
  });
  const targets = toTargets(entries, values['url-template'] ?? 'https://{domain}/');
  const extra = values.vendors
    ? validateVendorRules(JSON.parse(await readFile(values.vendors, 'utf8')))
    : [];
  const outDir = resolve(values.out ?? join(radarRoot, 'runs', timestamp()));
  const list: { path: string; sha256: string; id?: string } = {
    path: resolve(values.list),
    sha256: sha256Hex(text),
  };
  if (values['list-id']) list.id = values['list-id'];
  console.log(`Crawling ${targets.length} sites into ${outDir}`);
  const { report } = await crawl({
    targets,
    outDir,
    concurrency: int(values.concurrency, 4, 'concurrency'),
    timeoutMs: int(values.timeout, 30_000, 'timeout'),
    settleMs: int(values.settle, 5_000, 'settle'),
    pages: pagesPerSite(values.pages),
    allowRemote: values['allow-remote'] === true,
    respectRobots: values['ignore-robots'] !== true,
    headless: values.headful !== true,
    sandbox: values['no-sandbox'] !== true,
    isolated: values.isolated === true,
    denyAddresses: addresses(values['deny-address'] ?? []),
    nat64Prefixes: nat64Prefixes(values['nat64-prefix'] ?? []),
    hostUnreachable: values['host-unreachable'] === true,
    vendors: [...DEFAULT_VENDORS, ...extra],
    blocklistFiles: values.blocklist ?? [],
    list,
    log: (line) => console.log(line),
  });
  printSummary(report, outDir);
  return 0;
}

async function reportCommand(args: string[]): Promise<number> {
  const dir = args[0];
  if (!dir) throw new Error('report needs a run directory');
  const report = await buildReport(await RunStore.open(resolve(dir)));
  printSummary(report, resolve(dir));
  return 0;
}

async function selftestCommand(args: string[]): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      sites: { type: 'string' },
      concurrency: { type: 'string' },
      settle: { type: 'string' },
      out: { type: 'string' },
      'no-sandbox': { type: 'boolean' },
    },
  });
  const outDir = resolve(values.out ?? join(radarRoot, 'runs', `selftest-${timestamp()}`));
  const result = await runSelftest({
    sites: int(values.sites, 100, 'sites'),
    concurrency: int(values.concurrency, 8, 'concurrency'),
    settleMs: int(values.settle, 1500, 'settle'),
    sandbox: values['no-sandbox'] !== true,
    outDir,
    log: (line) => console.log(line),
  });
  printSummary(result.report, outDir);
  if (result.mismatches.length > 0) {
    console.error(`\nSelf-test failed with ${result.mismatches.length} mismatch(es):`);
    for (const line of result.mismatches) console.error(`  ${line}`);
    return 1;
  }
  console.log(`\nSelf-test passed: every site matches its ground truth.`);
  return 0;
}

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  switch (command) {
    case 'crawl':
      return crawlCommand(rest);
    case 'report':
      return reportCommand(rest);
    case 'selftest':
      return selftestCommand(rest);
    default:
      console.log(USAGE);
      return command === undefined || command === 'help' || command === '--help' ? 0 : 2;
  }
}

// A crawl handles untrusted input from every site it visits. An error that escapes a visit is
// logged and the run goes on; that visit still ends at its deadline.
for (const event of ['uncaughtException', 'unhandledRejection'] as const) {
  process.on(event, (error: unknown) => {
    console.error(
      `radar: ${event}, continuing: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
    );
  });
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (error: Error) => {
    console.error(`radar: ${error.message}`);
    process.exitCode = 1;
  },
);
