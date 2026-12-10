/**
 * Self-test: starts the synthetic web locally, crawls it with the real crawler and compares the
 * report with the ground truth of every site. Nothing leaves the machine: the crawl's egress policy
 * resolves `*.example` and `*.test` to the local server, allows only that server's port on the
 * loopback address and resolves no other name.
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { crawl } from './crawl.ts';
import type { EgressPolicy } from './egress.ts';
import type { Report } from './report.ts';
import { sha256Hex } from './store.ts';
import { BLOCKLIST, VENDOR_RULES } from './synthetic/scripts.ts';
import { startSyntheticWeb } from './synthetic/server.ts';
import { toTargets } from './targets.ts';
import { parseSiteList } from './tranco.ts';

export interface SelftestOptions {
  sites: number;
  concurrency: number;
  outDir: string;
  settleMs?: number;
  /** Chromium's sandbox (default on). */
  sandbox?: boolean;
  log?: (line: string) => void;
}

export interface SelftestResult {
  outDir: string;
  report: Report;
  mismatches: string[];
}

export const SELFTEST_LAUNCH = { args: ['--autoplay-policy=no-user-gesture-required'] };

const isSyntheticHost = (host: string) => /\.(example|test)\.?$/i.test(host);

/** Egress confined to the synthetic web on 127.0.0.1:`port`. */
export function syntheticEgress(port: number): EgressPolicy {
  return {
    resolve: async (host) => {
      if (isSyntheticHost(host)) return ['127.0.0.1'];
      throw new Error(`${host} is outside the synthetic web`);
    },
    allowLocal: (host, p) => isSyntheticHost(host) && p === port,
  };
}

export async function runSelftest(options: SelftestOptions): Promise<SelftestResult> {
  const web = await startSyntheticWeb(options.sites);
  try {
    const inputs = join(options.outDir, 'selftest-inputs');
    await mkdir(inputs, { recursive: true });
    const listPath = join(inputs, 'synthetic-list.csv');
    const blocklistPath = join(inputs, 'selftest-blocklist.txt');
    await writeFile(listPath, web.siteList);
    await writeFile(blocklistPath, BLOCKLIST);
    const crawlOptions = {
      targets: toTargets(parseSiteList(web.siteList), web.urlTemplate),
      outDir: options.outDir,
      concurrency: options.concurrency,
      timeoutMs: 20_000,
      settleMs: options.settleMs ?? 1500,
      allowRemote: false,
      respectRobots: true,
      headless: true,
      vendors: VENDOR_RULES,
      blocklistFiles: [blocklistPath],
      list: { path: listPath, id: `synthetic-${options.sites}`, sha256: sha256Hex(web.siteList) },
      sandbox: options.sandbox !== false,
      launch: SELFTEST_LAUNCH,
      egress: syntheticEgress(web.port),
      resolveCname: web.resolveCname,
    };
    const { report } = await crawl(
      options.log ? { ...crawlOptions, log: options.log } : crawlOptions,
    );
    return {
      outDir: options.outDir,
      report,
      mismatches: await compare(report, web, options.outDir),
    };
  } finally {
    await web.close();
  }
}

async function compare(
  report: Report,
  web: Awaited<ReturnType<typeof startSyntheticWeb>>,
  outDir: string,
): Promise<string[]> {
  const mismatches: string[] = [];
  const byDomain = new Map(report.sites.map((s) => [s.domain, s]));
  for (const site of web.sites) {
    const got = byDomain.get(site.domain);
    if (!got) {
      mismatches.push(`${site.domain}: not in the report`);
      continue;
    }
    const expectedStatus = site.status >= 400 ? 'http-error' : 'ok';
    if (got.status !== expectedStatus) {
      mismatches.push(`${site.domain}: status ${got.status}, expected ${expectedStatus}`);
    }
    if (got.techniques.join(',') !== site.expected.techniques.join(',')) {
      mismatches.push(
        `${site.domain}: techniques [${got.techniques}] expected [${site.expected.techniques}]`,
      );
    }
    const gotVendors = got.vendors.map((v) => v.id).join(',');
    const wantVendors = site.expected.vendors.map((v) => v.id).join(',');
    if (gotVendors !== wantVendors) {
      mismatches.push(`${site.domain}: vendors [${gotVendors}] expected [${wantVendors}]`);
    }
    for (const want of site.expected.vendors) {
      const vendor = got.vendors.find((v) => v.id === want.id);
      if (!vendor) continue;
      if (!vendor.servings.includes(want.serving)) {
        mismatches.push(
          `${site.domain}: ${want.id} served [${vendor.servings}] expected ${want.serving}`,
        );
      }
      if (vendor.avoidsListByFirstParty !== want.avoidsListByFirstParty) {
        mismatches.push(
          `${site.domain}: ${want.id} avoidsListByFirstParty ${vendor.avoidsListByFirstParty} expected ${want.avoidsListByFirstParty}`,
        );
      }
    }
    // Raw evidence: visit record, call log, script hashes and HAR.
    const har = JSON.parse(await readFile(join(outDir, got.evidence.har), 'utf8')) as {
      log?: { entries?: unknown[] };
    };
    if ((har.log?.entries?.length ?? 0) === 0) mismatches.push(`${site.domain}: empty HAR`);
    const scripts = JSON.parse(await readFile(join(outDir, got.evidence.scripts), 'utf8')) as {
      type: string;
      sha256?: string;
    }[];
    if (!scripts.some((s) => s.type === 'document' && s.sha256)) {
      mismatches.push(`${site.domain}: no document hash in scripts.json`);
    }
    const events = await readFile(join(outDir, got.evidence.events), 'utf8');
    if (site.expected.techniques.length > 0 && events.trim() === '') {
      mismatches.push(`${site.domain}: no observer events`);
    }
  }
  return mismatches;
}
