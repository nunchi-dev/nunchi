import { describe } from 'vitest';
import { mediaCollectors } from '../../../src/collectors/media/index.js';
import { networkCollectors } from '../../../src/collectors/network/index.js';
import { registryMetadataSuite } from '../_shared/registry.js';

describe('media and network collectors match the registry', () => {
  registryMetadataSuite(
    [...mediaCollectors, ...networkCollectors],
    ['M1', 'M2', 'M3', 'M4', 'M5', 'M6'],
  );
});
