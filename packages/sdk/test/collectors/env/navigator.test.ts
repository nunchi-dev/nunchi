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

  // W9's decision on ADR 0002: the string fields record exactly what was read, so an absent
  // property, a real null and a value of another type a page put there stay apart.
  it('records each string field exactly as read', async () => {
    const raw = await navigatorCollector.collect(
      context({
        navigator: { userAgent: 'UA', doNotTrack: null, platform: 42, appVersion: Number.NaN },
      }),
    );
    expect(raw.userAgent).toBe('UA');
    expect(raw.vendor).toEqual({ $js: 'undefined' });
    expect(raw.doNotTrack).toBeNull();
    expect(raw.platform).toBe(42);
    expect(raw.appVersion).toEqual({ $js: 'number', v: 'NaN' });
  });

  it('keeps absent properties apart instead of guessing', async () => {
    const raw = await navigatorCollector.collect(context({ navigator: { userAgent: 'UA' } }));
    expect(raw.oscpu).toEqual({ $js: 'undefined' });
    expect(raw.doNotTrack).toEqual({ $js: 'undefined' });
    expect(raw.plugins).toBeNull();
    expect(raw.languages).toBeNull();
    expect(raw.globalPrivacyControl).toBeNull();
    expect(raw.javaEnabled).toBeNull();
    expect(raw.cpuClass).toEqual({ $js: 'undefined' });
  });

  it('survives getters that throw', async () => {
    const hostile = Object.defineProperty({ userAgent: 'UA' }, 'platform', {
      get() {
        throw new Error('tampered');
      },
    });
    const raw = await navigatorCollector.collect(context({ navigator: hostile }));
    expect(raw.userAgent).toBe('UA');
    // What a getter that throws hides cannot be told from an absent property.
    expect(raw.platform).toEqual({ $js: 'undefined' });
  });

  // Review finding sdk-env-css-r5-4: one of these values lost the whole record.
  it('keeps the other fields beside a value that cannot be written out', async () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const throwing = (target: object) =>
      new Proxy(target, {
        get() {
          throw new Error('tampered');
        },
        ownKeys() {
          throw new Error('tampered');
        },
      });
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    let deep: unknown = 0;
    for (let i = 0; i < 60; i++) deep = { deep };
    const raw = await navigatorCollector.collect(
      context({
        navigator: {
          userAgent: 'UA',
          platform: cyclic,
          vendor: throwing({}),
          product: revoked.proxy,
          oscpu: deep,
          languages: throwing(['ko-KR']),
          plugins: { length: Number.POSITIVE_INFINITY },
          webdriver: true,
        },
      }),
    );
    expect(raw).toMatchObject({
      userAgent: 'UA',
      platform: { self: { $js: 'object', v: 'Object' } },
      vendor: { $js: 'object', v: 'object' },
      product: { $js: 'object', v: 'object' },
      languages: null,
      plugins: null,
      webdriver: true,
    });
    expect(JSON.stringify(raw.oscpu).split('deep').length).toBeLessThan(40);
  });

  // Review finding sdk-env-css-r6-3: an endless mimeTypes froze the page.
  it.each([Number.POSITIVE_INFINITY, 4e9, 10_001, -1, 1.5])(
    'records lists with a length no browser has as null (%s)',
    async (length) => {
      const raw = await navigatorCollector.collect(
        context({ navigator: { userAgent: 'UA', mimeTypes: { length }, plugins: { length } } }),
      );
      expect(raw).toMatchObject({ userAgent: 'UA', mimeTypes: null, plugins: null });
    },
  );

  // Review finding sdk-env-css-r7-1: null is for an absent list; FingerprintJS reads these as [].
  it.each([{}, true, 1, { length: '3' }])(
    'records plugins without a length as empty (%j)',
    async (plugins) => {
      const raw = await navigatorCollector.collect(context({ navigator: { plugins } }));
      expect(raw.plugins).toEqual([]);
    },
  );

  // Review finding sdk-env-css-r7-2: each list was bounded, but not all of them together, and
  // languages not at all.
  it('bounds the plugins and their MIME types together, and the languages', async () => {
    const nested: object = new Proxy(
      {},
      { get: (_, key) => (key === 'length' ? 10_000 : key === 'name' ? 'PDF Viewer' : nested) },
    );
    const raw = await navigatorCollector.collect(
      context({
        navigator: { userAgent: 'UA', plugins: nested, languages: new Array(4_294_967_295) },
      }),
    );
    expect(raw).toMatchObject({ userAgent: 'UA', plugins: null, languages: null });
    const many = { length: 2, 0: { length: 4999 }, 1: { length: 4999 } };
    const full = await navigatorCollector.collect(context({ navigator: { plugins: many } }));
    expect(full.plugins?.map((plugin) => plugin?.mimeTypes.length)).toEqual([4999, 4999]);
  });

  it('fails clearly when navigator is missing', async () => {
    await expect(navigatorCollector.collect(context({}))).rejects.toThrow(/navigator/);
  });
});
