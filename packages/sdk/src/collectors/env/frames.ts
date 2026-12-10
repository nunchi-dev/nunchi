import { readProp } from '../../core/read.js';

/**
 * Whether an ancestor frame has another origin (FingerprintJS's procedure): walks up the parents
 * and compares origins; a SecurityError on access means a cross-origin ancestor. Other errors
 * propagate.
 */
export function crossOriginAncestor(scope: object): boolean {
  let current: object = scope;
  for (;;) {
    const parent = readProp(current, 'parent') as object | undefined;
    if (!parent || parent === current) return false;
    try {
      const parentOrigin = (parent as Window).location.origin;
      const currentOrigin = (current as Window).location.origin;
      if (parentOrigin !== currentOrigin) return true;
    } catch (error) {
      if (error instanceof Error && error.name === 'SecurityError') return true;
      if ((error as { name?: unknown } | null)?.name === 'SecurityError') return true;
      throw error;
    }
    current = parent;
  }
}
