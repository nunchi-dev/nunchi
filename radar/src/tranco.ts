/**
 * Reads site lists in the Tranco format: one `rank,domain` pair per line, as in the `top-1m.csv`
 * file of https://tranco-list.eu/. Radar never downloads the list itself; pass the file you want
 * to measure, and record its list id with `--list-id` for reproducibility.
 */

export interface ListEntry {
  rank: number;
  domain: string;
}

const DOMAIN =
  /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

export function parseSiteList(text: string): ListEntry[] {
  const entries: ListEntry[] = [];
  const seen = new Set<string>();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === '' || line.startsWith('#')) continue;
    const [rankText, domainText] = line.split(',', 2).map((part) => part.trim());
    const rank = Number(rankText);
    const domain = (domainText ?? '').toLowerCase().replace(/\.$/, '');
    // Skips header rows ("rank,domain") and malformed lines.
    if (!Number.isInteger(rank) || rank < 1 || !DOMAIN.test(domain) || seen.has(domain)) continue;
    seen.add(domain);
    entries.push({ rank, domain });
  }
  return entries.sort((a, b) => a.rank - b.rank);
}

export function selectEntries(
  entries: readonly ListEntry[],
  options: { top?: number; offset?: number },
): ListEntry[] {
  const offset = options.offset ?? 0;
  const end = options.top === undefined ? undefined : offset + options.top;
  return entries.slice(offset, end);
}
