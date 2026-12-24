/**
 * Crawl targets. A target is "local" when it cannot reach the public internet: loopback and
 * private addresses and the reserved test names (`.localhost`, `.test`, `.example`, `.invalid`,
 * RFC 2606/6761). Crawling anything else needs an explicit `--allow-remote`.
 */

import { classifyHost, isLocalTarget } from '@nunchi/extension/core';
import type { ListEntry } from './tranco.ts';

export interface Target {
  rank: number;
  domain: string;
  url: string;
  /**
   * For a linked page of the site visited besides its home page (`--pages`), its number: 2 for
   * the first. Absent for the home page.
   */
  page?: number;
}

const RESERVED_SUFFIXES = ['.localhost', '.test', '.example', '.invalid'];

export function toTargets(entries: readonly ListEntry[], urlTemplate: string): Target[] {
  if (!urlTemplate.includes('{domain}')) throw new Error('--url-template must contain {domain}');
  return entries.map((entry) => {
    const url = urlTemplate.replaceAll('{domain}', entry.domain);
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`unsupported target URL ${url}`);
    }
    return { rank: entry.rank, domain: entry.domain, url: parsed.href };
  });
}

/** True when the host is a loopback, private or reserved test name. */
export function isLocalOnlyHost(host: string): boolean {
  const name = host.toLowerCase().replace(/\.$/, '');
  if (RESERVED_SUFFIXES.some((suffix) => name.endsWith(suffix) || name === suffix.slice(1))) {
    return true;
  }
  return isLocalTarget(classifyHost(name));
}

export function remoteTargets(targets: readonly Target[]): Target[] {
  return targets.filter((target) => !isLocalOnlyHost(new URL(target.url).hostname));
}
