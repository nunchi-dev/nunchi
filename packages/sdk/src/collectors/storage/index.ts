import type { Collector } from '../../core/types.js';
import { persistenceAuditCollector } from './persistence-audit.js';
import { pushEndpointCollector } from './push-endpoint.js';

export {
  clearPersistenceAudit,
  type PersistenceAuditRaw,
  type PersistenceStore,
  persistenceAuditCollector,
  RESEARCH_CONTRIBUTION,
} from './persistence-audit.js';
export { type PushEndpointRaw, pushEndpointCollector } from './push-endpoint.js';

/**
 * Storage-based identifier signals (catalog S1, S4, registry category `storage`).
 * storage.push-endpoint (S4) is T3: the runner starts it only once the consent UI granted
 * `notifications` (`collectAfterConsent`).
 */
export const storageCollectors: readonly Collector[] = [
  persistenceAuditCollector,
  pushEndpointCollector,
];
