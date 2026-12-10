/** The WebExtension API object: `browser` in Firefox, `chrome` in Chromium browsers. */
export const ext: typeof chrome =
  (globalThis as unknown as { browser?: typeof chrome }).browser ?? globalThis.chrome;
