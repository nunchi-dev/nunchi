/**
 * Deterministic serialisation used to compare repeated runs: object keys are sorted and
 * non-finite numbers are kept distinguishable (JSON would turn them into null).
 */
export function stableStringify(value: unknown): string {
  return JSON.stringify(normalize(value));
}

function normalize(value: unknown): unknown {
  if (typeof value === 'number' && !Number.isFinite(value)) return `#${String(value)}`;
  if (typeof value === 'bigint') return `#${value}n`;
  if (Array.isArray(value)) return value.map(normalize);
  if (ArrayBuffer.isView(value) && !(value instanceof DataView)) {
    return Array.from(value as unknown as ArrayLike<number>, normalize);
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) out[key] = normalize(record[key]);
    return out;
  }
  return value;
}
