/**
 * Manifest V3 for Chromium browsers (Chrome, Edge) and Firefox. Differences: Chromium runs the
 * background as a service worker; Firefox runs background scripts as an event page and needs an
 * add-on id. Both read `match_origin_as_fallback` (Chromium 99, Firefox 128): without it neither
 * puts content scripts into frames whose origin is opaque (a sandboxed `srcdoc`, a blank frame a
 * `data:` frame made), so code there would go unseen. The key adds no host permission.
 */

export type Target = 'chrome' | 'firefox';

export const TARGETS: readonly Target[] = ['chrome', 'firefox'];

export const ICON_SIZES = [16, 32, 48, 128] as const;

/**
 * First versions with MAIN-world content scripts declared in the manifest and the APIs used.
 * addons.mozilla.org requires new add-ons to declare `data_collection_permissions`; Firefox 127 and
 * earlier refuse the key and 128 to 139 accept it without reading it. Firefox 140 is a choice, not
 * a requirement: it is the first desktop version that reads the key (its built-in consent screen),
 * so `web-ext lint` gives no desktop warning, at the cost of Firefox 128 to 139. 128 would also do.
 */
export const MINIMUM_VERSIONS = { chrome: '119', firefox: '140.0' } as const;

/** Extension pages and workers may not open network connections. */
export const EXTENSION_PAGES_CSP = "script-src 'self'; object-src 'self'; connect-src 'none'";

const PERMISSIONS = ['storage', 'notifications', 'webRequest'];
const MATCHES = ['http://*/*', 'https://*/*'];

export function buildManifest(target: Target, version: string): Record<string, unknown> {
  const icons = Object.fromEntries(
    ICON_SIZES.map((size) => [String(size), `icons/icon-${size}.png`]),
  );
  const frameCoverage = {
    all_frames: true,
    match_about_blank: true,
    match_origin_as_fallback: true,
  };
  const manifest: Record<string, unknown> = {
    manifest_version: 3,
    name: '__MSG_extName__',
    description: '__MSG_extDescription__',
    version,
    default_locale: 'en',
    icons,
    action: { default_title: '__MSG_extName__', default_popup: 'popup.html', default_icon: icons },
    options_ui: { page: 'options.html', open_in_tab: false },
    background:
      target === 'chrome' ? { service_worker: 'background.js' } : { scripts: ['background.js'] },
    content_scripts: [
      {
        matches: MATCHES,
        js: ['main-world.js'],
        run_at: 'document_start',
        world: 'MAIN',
        ...frameCoverage,
      },
      { matches: MATCHES, js: ['relay.js'], run_at: 'document_start', ...frameCoverage },
    ],
    permissions: [...PERMISSIONS],
    host_permissions: MATCHES,
    content_security_policy: { extension_pages: EXTENSION_PAGES_CSP },
  };
  if (target === 'chrome') {
    manifest.minimum_chrome_version = MINIMUM_VERSIONS.chrome;
    // Which document contains a frame; Firefox does not tell.
    manifest.permissions = [...PERMISSIONS, 'webNavigation'];
  } else {
    manifest.browser_specific_settings = {
      gecko: {
        id: 'extension@nunchi-dev',
        strict_min_version: MINIMUM_VERSIONS.firefox,
        data_collection_permissions: { required: ['none'] },
      },
    };
  }
  return manifest;
}
