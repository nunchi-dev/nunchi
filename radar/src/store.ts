/**
 * Run directory layout (all paths relative to the run directory):
 *
 *   run.json                       run metadata: versions, options, list, browser, timings
 *   inputs/                        vendor rules and block lists used, copied for re-analysis
 *   sites/<rank>-<domain>/
 *     site.json                    visit record: status, timings, blocked requests, CNAMEs
 *     events.jsonl                 observer events (API calls with attributed scripts)
 *     scripts.json                 script and document responses with SHA-256
 *     network.har                  HAR of the visit (response bodies omitted)
 *     findings.json                derived: detector findings (recomputable)
 *   blobs/sha256/<ab>/<hash>       response bodies, content-addressed, shared across sites
 *   report.json, report.md         derived: run report (recomputable with `radar report`)
 */

import { createHash } from 'node:crypto';
import { appendFile, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Target } from './targets.ts';

export function sha256Hex(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export class RunStore {
  readonly dir: string;

  private constructor(dir: string) {
    this.dir = dir;
  }

  static async open(dir: string): Promise<RunStore> {
    await mkdir(dir, { recursive: true });
    return new RunStore(dir);
  }

  siteKey(target: Pick<Target, 'rank' | 'domain' | 'page'>): string {
    const site = `${String(target.rank).padStart(7, '0')}-${target.domain.replace(/[^a-z0-9.-]/gi, '_')}`;
    return target.page === undefined ? site : `${site}-p${target.page}`;
  }

  sitePath(key: string, file = ''): string {
    return join('sites', key, file);
  }

  path(relative: string): string {
    return join(this.dir, relative);
  }

  blobPath(sha256: string): string {
    return join('blobs', 'sha256', sha256.slice(0, 2), sha256);
  }

  /** Stores bytes once per SHA-256 and returns the digest. */
  async putBlob(bytes: Uint8Array): Promise<string> {
    const digest = sha256Hex(bytes);
    const path = this.path(this.blobPath(digest));
    await mkdir(dirname(path), { recursive: true });
    try {
      await writeFile(path, bytes, { flag: 'wx' });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    return digest;
  }

  async readBlob(sha256: string): Promise<Buffer> {
    return readFile(this.path(this.blobPath(sha256)));
  }

  async writeText(relative: string, text: string): Promise<void> {
    const path = this.path(relative);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, text);
  }

  async writeJson(relative: string, value: unknown): Promise<void> {
    await this.writeText(relative, `${JSON.stringify(value, null, 2)}\n`);
  }

  async writeJsonl(relative: string, rows: readonly unknown[]): Promise<void> {
    await this.writeText(relative, rows.map((row) => `${JSON.stringify(row)}\n`).join(''));
  }

  /** Adds one row to a JSON Lines file, which is created if needed. */
  async appendJsonl(relative: string, row: unknown): Promise<void> {
    const path = this.path(relative);
    await mkdir(dirname(path), { recursive: true });
    await appendFile(path, `${JSON.stringify(row)}\n`);
  }

  async readJson<T>(relative: string): Promise<T> {
    return JSON.parse(await readFile(this.path(relative), 'utf8')) as T;
  }

  async readJsonl<T>(relative: string): Promise<T[]> {
    const text = await readFile(this.path(relative), 'utf8').catch(() => '');
    return text
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => JSON.parse(line) as T);
  }

  async exists(relative: string): Promise<boolean> {
    return stat(this.path(relative)).then(
      () => true,
      () => false,
    );
  }

  async siteKeys(): Promise<string[]> {
    const entries = await readdir(this.path('sites')).catch(() => [] as string[]);
    return entries.sort();
  }
}
