import { describe, expect, it } from 'vitest';
import { startedWorkers } from '../../src/core/workers.ts';
import {
  locate,
  serviceWorkerScope,
  sharedWorkerName,
} from '../../src/main-world/instrument/workers.ts';

describe('startedWorkers', () => {
  it('counts recorded starts and those beyond the limits', () => {
    const events = [
      { kind: 'worker.start', api: 'Worker' },
      { kind: 'canvas.readback', api: 'HTMLCanvasElement.toDataURL' },
      { kind: 'worker.start', api: 'ServiceWorkerContainer.register' },
    ] as const;
    expect(startedWorkers(events, undefined)).toBe(2);
    expect(
      startedWorkers(events, {
        'worker.start Worker': 3,
        'canvas.readback HTMLCanvasElement.toDataURL': 9,
        'worker.start SharedWorker': -1,
        'worker.start Worklet.addModule': 'many',
      }),
    ).toBe(5);
  });

  it('leaves out service workers where the browser blocks them', () => {
    const events = [
      { kind: 'worker.start', api: 'Worker' },
      { kind: 'worker.start', api: 'ServiceWorkerContainer.register' },
    ] as const;
    const suppressed = {
      'worker.start ServiceWorkerContainer.register': 4,
      'worker.start Worklet.addModule': 2,
    };
    expect(startedWorkers(events, suppressed)).toBe(8);
    expect(startedWorkers(events, suppressed, { services: false })).toBe(3);
  });

  it('counts the same shared or service worker once across documents', () => {
    const url = 'https://shop.example/w.js';
    const shared = (name?: string) => ({
      kind: 'worker.start' as const,
      api: 'SharedWorker',
      data: { type: 'shared', scheme: 'https', url, ...(name === undefined ? {} : { name }) },
    });
    const service = (scope?: string) => ({
      kind: 'worker.start' as const,
      api: 'ServiceWorkerContainer.register',
      data: { type: 'service', scheme: 'https', url, ...(scope === undefined ? {} : { scope }) },
    });
    const root = 'https://shop.example/';
    // Same name twice, another name, and two whose name was not read.
    expect(
      startedWorkers([shared(''), shared(''), shared('a'), shared(), shared()], undefined),
    ).toBe(4);
    expect(startedWorkers([service(root), service(root), service(), service()], undefined)).toBe(3);
    // A cut name or URL may stand for different workers.
    const cut = { ...shared('a'.repeat(200)), data: { ...shared('a').data, nameCut: true } };
    expect(startedWorkers([cut, cut], undefined)).toBe(2);
    const longUrl = `https://shop.example/${'u'.repeat(2048)}`.slice(0, 2048);
    const long = { ...shared(''), data: { ...shared('').data, url: longUrl } };
    expect(startedWorkers([long, long], undefined)).toBe(2);
    expect(
      startedWorkers(
        [
          {
            kind: 'worker.start',
            api: 'SharedWorker',
            data: { type: 'shared', scheme: 'blob', name: '' },
          },
        ],
        undefined,
      ),
    ).toBe(1);
  });
});

describe('locate', () => {
  const base = 'https://shop.example/a/page.html';
  it('keeps the address of a script with one of its own, without the fragment', () => {
    expect(locate('w.js#x', base)).toEqual({ scheme: 'https', url: 'https://shop.example/a/w.js' });
    expect(locate('http://cdn.example/w.js?v=1', base)).toEqual({
      scheme: 'http',
      url: 'http://cdn.example/w.js?v=1',
    });
  });
  it('keeps only the scheme of blob, data and other scripts', () => {
    expect(locate('blob:https://shop.example/1234', base)).toEqual({ scheme: 'blob' });
    expect(locate('data:text/javascript,1', base)).toEqual({ scheme: 'data' });
    expect(locate('javascript:1', base)).toEqual({ scheme: 'other' });
    expect(locate('http://[', base)).toBeUndefined();
  });
  // Review finding: a page that replaces `URL` must not change or hide where a worker came from.
  it('parses with the original URL, whatever the page put in its place', () => {
    const original = globalThis.URL;
    const protocol = Object.getOwnPropertyDescriptor(original.prototype, 'protocol');
    try {
      globalThis.URL = class {
        protocol = 'blob:';
        href = '';
      } as unknown as typeof URL;
      Object.defineProperty(original.prototype, 'protocol', {
        configurable: true,
        get() {
          throw new Error('page');
        },
      });
      expect(locate('/w.js?secret=1', base)).toEqual({
        scheme: 'https',
        url: 'https://shop.example/w.js?secret=1',
      });
    } finally {
      globalThis.URL = original;
      if (protocol) Object.defineProperty(original.prototype, 'protocol', protocol);
    }
  });
});

describe('sharedWorkerName', () => {
  it('reads the name as the browser turns it into a string', () => {
    expect(sharedWorkerName(undefined)).toBe('');
    expect(sharedWorkerName(null)).toBe('');
    expect(sharedWorkerName('a')).toBe('a');
    expect(sharedWorkerName(1)).toBe('1');
    expect(sharedWorkerName({ name: 2 })).toBe('2');
    expect(sharedWorkerName({ type: 'module' })).toBe('');
    expect(sharedWorkerName(Object.create({ name: 'inherited' }))).toBe('inherited');
  });

  // Review finding: a start whose name cannot be read must still count, and each time.
  it('gives no name where reading it would run page code', () => {
    expect(
      sharedWorkerName({
        get name() {
          return 'a';
        },
      }),
    ).toBeUndefined();
    expect(sharedWorkerName({ name: { toString: () => 'a' } })).toBeUndefined();
    expect(sharedWorkerName(Symbol('a'))).toBeUndefined();
    const throwing = new Proxy(
      {},
      {
        getOwnPropertyDescriptor() {
          throw new Error('page');
        },
      },
    );
    expect(sharedWorkerName(throwing)).toBeUndefined();
  });
});

describe('serviceWorkerScope', () => {
  const script = 'https://shop.example/js/sw.js';
  const page = 'https://shop.example/a/b/page.html';
  it("resolves a named scope against the page, by default the script's folder", () => {
    expect(serviceWorkerScope(undefined, script, page)).toBe('https://shop.example/js/');
    expect(serviceWorkerScope({}, script, page)).toBe('https://shop.example/js/');
    expect(serviceWorkerScope({ scope: '/' }, script, page)).toBe('https://shop.example/');
    expect(serviceWorkerScope({ scope: '/elsewhere/' }, script, page)).toBe(
      'https://shop.example/elsewhere/',
    );
    // As Chromium and Firefox do: relative to the page, not to the script.
    expect(serviceWorkerScope({ scope: 'x/' }, script, page)).toBe('https://shop.example/a/b/x/');
  });

  it('gives no scope where reading it would run page code', () => {
    expect(
      serviceWorkerScope(
        {
          get scope() {
            return '/';
          },
        },
        script,
        page,
      ),
    ).toBeUndefined();
  });
});
