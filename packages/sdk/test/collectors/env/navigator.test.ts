import { describe, expect, it } from 'vitest';
import { navigatorCollector } from '../../../src/collectors/env/navigator.js';
import { fakeContext as context } from '../../fake-env.js';

describe('env.navigator', () => {
  it('captures navigator values exactly as exposed', async () => {
    const raw = await navigatorCollector.collect(
      context({
        navigator: {
          userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
          platform: 'Win32',
          vendor: 'Google Inc.',
          productSub: '20030107',
          language: 'ko-KR',
          languages: ['ko-KR', 'en-US'],
          cookieEnabled: true,
          doNotTrack: null,
          webdriver: false,
          pdfViewerEnabled: true,
          plugins: {
            length: 2,
            0: {
              name: 'PDF Viewer',
              filename: 'internal-pdf-viewer',
              description: 'Portable Document Format',
              length: 1,
              0: { type: 'application/pdf', suffixes: 'pdf', description: 'PDF' },
            },
            1: null,
          },
          javaEnabled: () => false,
          mimeTypes: [{ type: 'application/pdf' }],
          onLine: true,
        },
      }),
    );
    expect(raw.userAgent).toBe('Mozilla/5.0 (Windows NT 10.0; Win64; x64)');
    expect(raw.languages).toEqual(['ko-KR', 'en-US']);
    expect(raw.plugins).toEqual([
      {
        name: 'PDF Viewer',
        filename: 'internal-pdf-viewer',
        description: 'Portable Document Format',
        mimeTypes: [{ type: 'application/pdf', suffixes: 'pdf', description: 'PDF' }],
      },
      null,
    ]);
    expect(raw.javaEnabled).toBe(false);
    expect(raw.mimeTypes).toEqual(['application/pdf']);
    expect(raw.webdriver).toBe(false);
  });

  it('keeps absent properties as null instead of guessing', async () => {
    const raw = await navigatorCollector.collect(context({ navigator: { userAgent: 'UA' } }));
    expect(raw.oscpu).toBeNull();
    expect(raw.doNotTrack).toBeNull();
    expect(raw.plugins).toBeNull();
    expect(raw.languages).toBeNull();
    expect(raw.globalPrivacyControl).toBeNull();
    expect(raw.javaEnabled).toBeNull();
    expect(raw.cpuClass).toBeNull();
  });

  it('survives getters that throw', async () => {
    const hostile = Object.defineProperty({ userAgent: 'UA' }, 'platform', {
      get() {
        throw new Error('tampered');
      },
    });
    const raw = await navigatorCollector.collect(context({ navigator: hostile }));
    expect(raw.userAgent).toBe('UA');
    expect(raw.platform).toBeNull();
  });

  it('fails clearly when navigator is missing', async () => {
    await expect(navigatorCollector.collect(context({}))).rejects.toThrow(/navigator/);
  });
});
