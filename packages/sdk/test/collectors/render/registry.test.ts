import { describe } from 'vitest';
import { renderCollectors } from '../../../src/collectors/render/index.js';
import { registryMetadataSuite } from '../_shared/registry.js';

describe('render collectors match the registry', () => {
  registryMetadataSuite(
    renderCollectors,
    ['R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R7', 'R8', 'R9'],
    ['render.gpu-timing'],
  );
});
