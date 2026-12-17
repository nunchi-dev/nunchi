import { describe, expect, it } from 'vitest';
import { startedWorkers } from '../../src/core/workers.ts';
import { locate } from '../../src/main-world/instrument/workers.ts';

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
