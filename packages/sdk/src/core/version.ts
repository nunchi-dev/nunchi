import type { Build } from './payload.js';

/** Version of @nunchi/sdk; kept equal to package.json by test/core/version.test.ts. */
export const SDK_VERSION = '0.0.0';

/** Build identity reported in payloads; bundlers may replace `buildHash`. */
export const SDK_BUILD: Build = Object.freeze({ version: SDK_VERSION, buildHash: 'dev' });
