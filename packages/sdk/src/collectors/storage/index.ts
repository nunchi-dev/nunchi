import type { Collector } from '../../core/types.js';
import { persistenceAuditCollector } from './persistence-audit.js';

export {
  clearPersistenceAudit,
  type PersistenceAuditRaw,
  type PersistenceStore,
  persistenceAuditCollector,
  RESEARCH_CONTRIBUTION,
} from './persistence-audit.js';

/** Storage-based identifier signals (catalog S1, registry category `storage`). */
export const storageCollectors: readonly Collector[] = [persistenceAuditCollector];
