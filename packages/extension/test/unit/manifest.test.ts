import { inflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { renderIconPng, renderIconRgba } from '../../src/build/icons.ts';
import { buildManifest, EXTENSION_PAGES_CSP, ICON_SIZES } from '../../src/build/manifest.ts';
import { crc32, encodePng } from '../../src/build/png.ts';

describe('buildManifest', () => {
  for (const target of ['chrome', 'firefox'] as const) {
    describe(target, () => {
      const manifest = buildManifest(target, '0.1.0') as Record<string, unknown> & {
        content_scripts: Record<string, unknown>[];
      };

      it('is Manifest V3 with localized name and description', () => {
        expect(manifest).toMatchObject({
          manifest_version: 3,
          name: '__MSG_extName__',
          description: '__MSG_extDescription__',
          default_locale: 'en',
          version: '0.1.0',
        });
      });

      it('observes in the MAIN world at document_start in every frame, relaying from the isolated world', () => {
        const [observer, relay] = manifest.content_scripts;
        expect(observer).toMatchObject({
          js: ['main-world.js'],
          world: 'MAIN',
          run_at: 'document_start',
          all_frames: true,
          match_about_blank: true,
          // Frames with an opaque origin (sandboxed srcdoc, blank frames of data: frames), in
          // Firefox as in Chromium.
          match_origin_as_fallback: true,
        });
        expect(relay).toMatchObject({
          js: ['relay.js'],
          run_at: 'document_start',
          all_frames: true,
          match_about_blank: true,
          match_origin_as_fallback: true,
        });
        expect(relay).not.toHaveProperty('world');
      });

      it('asks only for the permissions it uses and forbids network connections from its pages', () => {
        // Chromium only: which document contains a frame.
        const more = target === 'chrome' ? ['webNavigation'] : [];
        expect(manifest.permissions).toEqual(['storage', 'notifications', 'webRequest', ...more]);
        expect(manifest.host_permissions).toEqual(['http://*/*', 'https://*/*']);
        expect(manifest.content_security_policy).toEqual({ extension_pages: EXTENSION_PAGES_CSP });
        expect(EXTENSION_PAGES_CSP).toContain("connect-src 'none'");
      });

      it('declares every icon size', () => {
        expect(Object.keys(manifest.icons as object)).toEqual(ICON_SIZES.map(String));
      });
    });
  }

  it('uses a service worker in Chromium and an event page with an add-on id in Firefox', () => {
    const chrome = buildManifest('chrome', '1.0.0');
    const firefox = buildManifest('firefox', '1.0.0');
    expect(chrome.background).toEqual({ service_worker: 'background.js' });
    expect(chrome.minimum_chrome_version).toBe('119');
    expect(firefox.background).toEqual({ scripts: ['background.js'] });
    expect(firefox.browser_specific_settings).toMatchObject({
      gecko: {
        id: 'extension@nunchi-dev',
        strict_min_version: '140.0',
        data_collection_permissions: { required: ['none'] },
      },
    });
  });
});

describe('icons', () => {
  it('encodes valid PNGs at every size', () => {
    for (const size of ICON_SIZES) {
      const png = renderIconPng(size);
      expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const view = new DataView(png.buffer, png.byteOffset);
      expect(view.getUint32(16)).toBe(size);
      expect(view.getUint32(20)).toBe(size);
    }
  });

  it('round-trips pixels through the encoder', () => {
    const rgba = renderIconRgba(16);
    const png = encodePng(16, 16, rgba);
    const view = new DataView(png.buffer, png.byteOffset);
    const idatLength = view.getUint32(33);
    const raw = inflateSync(png.subarray(41, 41 + idatLength));
    expect(raw.length).toBe(16 * (16 * 4 + 1));
    expect([...raw.subarray(1, 65)]).toEqual([...rgba.subarray(0, 64)]);
  });

  it('draws an amber iris in the centre and transparent corners', () => {
    const size = 48;
    const rgba = renderIconRgba(size);
    const at = (x: number, y: number) => [
      ...rgba.subarray((y * size + x) * 4, (y * size + x) * 4 + 4),
    ];
    expect(at(0, 0)[3]).toBe(0);
    expect(at(17, 24)).toEqual([0xf5, 0x9e, 0x0b, 255]);
  });

  it('computes the standard CRC-32', () => {
    expect(crc32(new TextEncoder().encode('IEND'))).toBe(0xae426082);
  });
});
