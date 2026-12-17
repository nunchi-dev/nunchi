import { inRegistryOrder } from '../core/registry.js';
import type { Collector } from '../core/types.js';
import { audioCollectors } from './audio/index.js';
import { behaviorCollectors } from './behavior/index.js';
import { consentCollectors } from './consent/index.js';
import { cssCollectors } from './css/index.js';
import { engineCollectors } from './engine/index.js';
import { envCollectors } from './env/index.js';
import { extCollectors } from './ext/index.js';
import { hardwareCollectors } from './hardware/index.js';
import { mediaCollectors } from './media/index.js';
import { renderCollectors } from './render/index.js';
import { storageCollectors } from './storage/index.js';

export { audioCollectors } from './audio/index.js';
export { behaviorCollectors } from './behavior/index.js';
export { consentCollectors } from './consent/index.js';
export { cssCollectors } from './css/index.js';
export { engineCollectors } from './engine/index.js';
export { envCollectors, type NavigatorRaw, navigatorCollector } from './env/index.js';
export { extCollectors } from './ext/index.js';
export { hardwareCollectors } from './hardware/index.js';
export { mediaCollectors } from './media/index.js';
export { renderCollectors } from './render/index.js';
export {
  clearPersistenceAudit,
  type PersistenceStore,
  RESEARCH_CONTRIBUTION,
  storageCollectors,
} from './storage/index.js';

/**
 * Every implemented collector, sorted by registry order, except the opt-in `networkCollectors`
 * (media.ice), which a page passes itself (see the SDK README).
 *
 * Each category directory exports one `<category>Collectors` array from its `index.ts`. Adding a
 * category takes one import line and one spread line here; the order of the spreads does not
 * matter because the result is sorted by registry position.
 */
export const collectors: readonly Collector[] = inRegistryOrder([
  ...envCollectors,
  ...cssCollectors,
  ...engineCollectors,
  ...hardwareCollectors,
  ...consentCollectors,
  ...storageCollectors,
  ...extCollectors,
  ...behaviorCollectors,
  ...renderCollectors,
  ...audioCollectors,
  ...mediaCollectors,
]);
