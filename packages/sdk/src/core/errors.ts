import type { SignalError } from './types.js';

export class CollectorTimeoutError extends Error {
  override name = 'TimeoutError';

  constructor(id: string, timeoutMs: number) {
    super(`${id} exceeded ${timeoutMs} ms`);
  }
}

/** Error name and message exactly as thrown; both are signals in their own right. */
export function toSignalError(error: unknown): SignalError {
  if (error instanceof Error) {
    return { name: error.name || 'Error', message: error.message };
  }
  return { name: 'NonError', message: describeValue(error) };
}

function describeValue(value: unknown): string {
  try {
    return String(value);
  } catch {
    return '[unprintable value]';
  }
}
