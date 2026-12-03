// Reference implementations of the uniqueness metrics (plan §5.6), used only to compute the
// sample statistics. The analysis track (W5) computes the real ones; the tests pin the
// definitions so both can be compared.

export function countValues<T>(values: Iterable<T>): Map<T, number> {
  const counts = new Map<T, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return counts;
}

function total(counts: Iterable<number>): number {
  let sum = 0;
  for (const n of counts) sum += n;
  return sum;
}

/** Unbiased Simpson index Σnᵢ(nᵢ−1)/N(N−1); 0 for fewer than two observations. */
export function simpsonIndex(counts: Iterable<number>): number {
  const list = [...counts];
  const n = total(list);
  if (n < 2) return 0;
  return list.reduce((sum, c) => sum + c * (c - 1), 0) / (n * (n - 1));
}

/** Shannon entropy in bits. */
export function entropyBits(counts: Iterable<number>): number {
  const list = [...counts];
  const n = total(list);
  if (n === 0) return 0;
  return list.reduce((sum, c) => (c === 0 ? sum : sum - (c / n) * Math.log2(c / n)), 0);
}

/** Share of observations whose value occurs exactly once. */
export function shareUnique(counts: Iterable<number>): number {
  const list = [...counts];
  const n = total(list);
  if (n === 0) return 0;
  return list.filter((c) => c === 1).length / n;
}

const SEPARATOR = '\u0001';

/**
 * Single-measurement removal: of the rows whose full key is unique, the share that are no longer
 * unique once column `column` is left out.
 */
export function singleMeasurementRemoval(
  rows: readonly (readonly string[])[],
  column: number,
): number {
  const full = rows.map((row) => row.join(SEPARATOR));
  const fullCounts = countValues(full);
  const unique = rows.filter((_, i) => fullCounts.get(full[i] as string) === 1);
  if (unique.length === 0) return 0;
  const reduced = (row: readonly string[]) => row.filter((_, i) => i !== column).join(SEPARATOR);
  const reducedCounts = countValues(rows.map(reduced));
  const lost = unique.filter((row) => (reducedCounts.get(reduced(row)) ?? 0) > 1).length;
  return lost / unique.length;
}
